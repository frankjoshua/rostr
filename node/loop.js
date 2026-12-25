'use strict';
// "Reconcile now" is SIGUSR1, and Node opens its debugger (a local port anyone on the computer can run code
// through) on a SIGUSR1 nobody handles. So it is handled before anything else loads. One that arrives before the
// loop is ready needs nothing more: the first pass is about to run.
let onSignal = null;
process.on('SIGUSR1', () => onSignal?.());

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { reconcile, isExpired } = require('../shared/reconcile');
const { loadConfig, readToken, configPath, timings } = require('./config');
const { useStateDir, readJson, writeJson, statePath, stateDir, lockLoop } = require('./state');
const { getHost } = require('./hosts');
const { channelTypesFor } = require('./channels');
const { execute } = require('./execute');
const { markAsleep, anyAsleep, readWakes, writeWake } = require('./sleep-state');
const { observeSessionActivity } = require('./sleep-activity');
const { connect } = require('./link');
const { planAttachments, runAttachments } = require('./attach');
const { buildInput, exitResults, dueRefusals, buildReport, markSent, queueResults, queueUsage, helloFrame } = require('./pass');
const { collectUsage, usageAgents, emptyState, PASS_BYTES } = require('./usage');
const { collectInference, inferenceAgents, reportedInference } = require('./usage/inference');
const { watchLimits } = require('./limits');
const { agentChanges } = require('./register');
const { watch, unobserved, keepEnded, released: letGo, retiring, pruneRemoved, CONFIRM_MS } = require('./ends');
const sys = require('./sys');

const DEBOUNCE_MS = 2_000;      // spec §6.3: a pass this long after the host last announced something
const FAILING_EVERY_MS = 600_000; // a pass that keeps failing the same way says so this often (a host that is down fails every pass)
const DESIRED_WAIT_MS = 15_000; // how long the first pass waits for the server's desired state before using the cached one
const HOST_CHANGES = new Set(['launch', 'rename', 'relabel', 'expire', 'sleep', 'wake']);

const describe = (a) => `${a.type}:${a.name || a.label || a.instance_id || a.id}`;
const configArg = () => { const at = process.argv.indexOf('--config'); return at >= 0 ? process.argv[at + 1] : undefined; };

// The loop of one node: its config file names the host it serves (node/hosts) and nothing below knows which.
async function main(file = configArg() ?? configPath()) {
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const cfg = loadConfig(file);
  useStateDir(cfg.state_dir);
  const adapter = getHost(cfg.host.type);
  const { can, describes, durable, reads } = adapter.traits;
  const readers = adapter.traits.sessions === 'native'; // the kind readers apply: session ids are the programs' own files here
  const knobs = timings(); // harness knobs; production sets none
  const idlePassMs = knobs.idlePassMs ?? adapter.traits.idlePassMs, desiredWaitMs = knobs.desiredWaitMs ?? DESIRED_WAIT_MS;
  lockLoop(cfg.file); // one loop per node; loop.pid identifies its holder
  const desiredPath = path.resolve(statePath('desired.json'));
  process.on('exit', () => {
    try { if (readJson('loop.pid', null)?.pid === process.pid) fs.unlinkSync(statePath('loop.pid')); } catch { /* best effort */ }
  });
  const token = readToken(cfg);
  const types = channelTypesFor(adapter.type);
  const getType = (id) => (Object.hasOwn(types, id) ? types[id] : null);
  const observers = Object.values(types).filter((t) => t.observe);

  let desired = readJson('desired.json', { revision: 0, agents: [], bindings: {} });
  let desiredSaved = true;
  let bindings = readJson('bindings.json', {});
  let backoff = readJson('backoff.json', {});
  const pending = readJson('report.json', { sessions: {}, results: [], usage: {} });
  const usage = readJson('usage.json', emptyState());
  let savedUsage = null; // usage.json as last written by this run
  let attachments = readJson('attachments.json', {});
  let turnedOff = readJson('turned-off.json', {});
  // Working folders the host announced removed ({path: {at, reason}}): their agents are retired, never relaunched
  // (node/ends.js). Seen only while the host runs and the client watches, like a channel turned off by hand.
  let removed = readJson('removed-paths.json', {});
  // Agents whose instance ended ({agent_id: {instance_id, cause, reason, at}}): closed by hand or a program not
  // relaunched on exit that this run saw end, or what a host that keeps a record says became of it. Retired, never
  // relaunched; kept until desired drops them, so a client restarted before the server confirmed does not relaunch
  // them (a program's end is dropped if a person turns relaunch_on_exit back on meanwhile).
  let ended = readJson('ended.json', {});
  // Instances whose agent left desired while it still ran there (retired through the API, moved away): not
  // registered again while that agent runs ({instance_id: uid}; node/ends.js released).
  let released = readJson('released.json', {});
  // Server-pushed binding changes (rebind on this node): applied at the start of the next pass so an in-flight pass
  // cannot clobber them back to the old local binding.
  const serverRebinds = new Map();
  // Hand-close and exit watch for this run only (node/ends.js watch): bound instances seen, those that ended
  // once, and instances the host announced exited. Empty after a restart of the host or the client, so neither
  // ends anything.
  let seen = new Map(), gone = new Map();
  const exitedInstances = new Set();
  const noProfileLogged = new Set();
  let lastChanges = '[]';
  // Configured channels this run of the client has seen attached: only these can be detached by hand
  // (spec §6.3). Empty after a restart of the host, so a restart is never read as a decision.
  let watched = new Set();
  let refusals = new Map(), exited = new Set(), toAck = null;
  // node.toml has no node name and `desired` carries none: display text uses the short hostname
  const node = { name: os.hostname().split('.')[0], ssh_target: cfg.ssh_target };
  let running = false, again = null, debounceTimer = null, idleTimer = null, confirmTimer = null;
  let link = null;
  let failing = null; // the failure the passes are in: {message, at, more}

  function stop(code, why) { log(`${why}; exiting`); link?.close(); process.exit(code); }
  // A state file written from a host or WebSocket handler, outside a pass: a full disk there must not end the
  // loop (nothing would start it again). The value stays in memory and the next write tries again.
  function save(name, value) {
    try { writeJson(name, value); return true; } catch (e) { log(`could not write ${name}: ${e.message}`); return false; }
  }

  // Nothing is decided from the cached desired state until the server has sent the current one: an agent retired
  // or moved to another computer while this one was off would be launched from the cache and left running. When
  // the server does not answer in time (it is down, or unreachable) the cache is all there is, and it is used.
  let awaitingDesired = setTimeout(() => {
    log(`no desired state from the server after ${Math.round(desiredWaitMs / 1000)} s: using the cached one (revision ${desired.revision})`);
    begin('startup');
  }, desiredWaitMs);
  function begin(why) { clearTimeout(awaitingDesired); awaitingDesired = null; request(why); }

  const host = await adapter.open({
    settings: cfg.host, cfg, log,
    on: {
      changed: (why) => { clearTimeout(debounceTimer); debounceTimer = setTimeout(() => request(why), DEBOUNCE_MS); },
      exited: (instanceId) => exitedInstances.add(instanceId),
      removed: (folder, reason) => { removed = { ...removed, [folder]: { at: Date.now(), reason } }; save('removed-paths.json', removed); },
      closed: (why, failed) => stop(failed ? 1 : 0, why),
    },
  });
  const hello = {
    host: { type: adapter.type, id: host.id, can, describes, durable, reads },
    channelTypes: Object.keys(types),
    versions: { node: require('../package.json').version, ...host.versions },
  };

  link = connect({
    url: cfg.ws_url, token, log,
    hello: () => helloFrame(cfg, hello, desired.revision),
    onDesired: (frame) => {
      // Policy changes can keep the same revision. Always take the full frame.
      if (frame.released) {
        released = { ...released, ...frame.released };
        save('released.json', released);
      }
      const prevBindings = desired.bindings || {};
      const nextBindings = frame.bindings || {};
      for (const [id, sb] of Object.entries(nextBindings)) {
        // A restart can land between saving desired.json and applying it to bindings.json.
        if (sb?.instance_id && (sb.instance_id !== prevBindings[id]?.instance_id
          || (bindings[id] && sb.instance_id !== bindings[id].instance_id)
          || (ended[id] && sb.instance_id !== ended[id].instance_id))) {
          serverRebinds.set(id, { instance_id: sb.instance_id, ...(sb.uid && { uid: sb.uid }) });
        }
      }
      desired = { revision: frame.revision, agents: frame.agents, bindings: nextBindings, sleep_after: frame.sleep_after ?? null };
      desiredSaved = save('desired.json', desired);
      toAck = frame.revision;
      begin('desired');
    },
    onFatal: (e) => stop(1, `server link stopped: ${e.message}`),
  });

  onSignal = () => request('signal');
  process.on('SIGTERM', () => stop(0, 'SIGTERM'));
  process.on('SIGINT', () => stop(0, 'SIGINT'));

  log(`rostr-node up: node=${cfg.node_id} server=${cfg.server} host=${adapter.type} ${host.where ?? `id=${host.id}`} state=${stateDir()}`);
  if (Object.values(knobs).some((v) => v !== undefined)) log(`timings from the environment: ${JSON.stringify(knobs)}`);
  const limits = cfg.limits.length > 0 && watchLimits({ sources: cfg.limits, nodeId: cfg.node_id, onFresh: () => request('limits'), log });

  // One pass at a time; requests during a pass coalesce into one more pass. None before the first one (begin).
  async function request(why) {
    if (awaitingDesired) return;
    if (running) { again = why; return; }
    running = true;
    clearTimeout(idleTimer);
    try {
      await pass(why);
      while (again) { const next = again; again = null; await pass(next); }
    } finally {
      running = false;
      idleTimer = setTimeout(() => request('timer'), idlePassMs);
    }
  }

  // spec §6.3 step 5: attach configured channels of running agents, detach the rest, and pick up channels
  // attached or detached by hand in the host; returns the report's channel items and channel changes.
  // observed: the host's instances; bound: {[agentId]: {instance_id}}; refused: agent ids this node will not run.
  function attachStep(observed, bound, refused) {
    const plan = planAttachments({
      desired: desired.agents, bindings: bound, observedById: new Map(observed.map((p) => [p.id, p])), attachments, refused,
      watched, turnedOff, getType, observers,
    });
    const done = runAttachments(plan, { settings: cfg.channels, node, sys, log, getType });
    attachments = done.attachments;
    turnedOff = done.turnedOff;
    watched = done.watched;
    writeJson('attachments.json', attachments);
    writeJson('turned-off.json', turnedOff);
    return { channelItems: done.report, channelChanges: done.changes };
  }

  // What the host shows now, with the sleep screens among it told apart and each bound omp session's last write
  // (bound: the bindings to read those by). On a durable host, persistent agents (relaunch_on_exit true) name their
  // bound instance so the adapter can keep observing them when the host hides quiet instances. → { snapshot, now }.
  async function look(bound) {
    // The old instance of a move stays observable for rollback even while the host hides quiet instances.
    const keep = durable ? Object.keys(released) : [];
    if (durable) {
      const now = Date.now();
      for (const a of desired.agents) {
        if (a.relaunch_on_exit === false || isExpired(a, now)) continue;
        const id = bound[a.id]?.instance_id ?? (adapter.traits.sessions === 'host' ? a.session_id : null);
        if (id) keep.push(id);
      }
    }
    const snapshot = await host.observe(keep.length ? { keep } : undefined);
    const now = Date.now();
    if (host.screens && anyAsleep(desired)) markAsleep(snapshot.instances, await host.screens(snapshot), bindings, desired);
    if (readers && desired.sleep_after) observeSessionActivity(snapshot.instances, bound, desired.agents, now);
    return { snapshot, now };
  }

  async function pass(why) {
    try {
      const start = desired; // a push during an observation schedules another pass with its own bindings
      const { revision } = start;
      let endedChanged = false;
      for (const [id, sb] of serverRebinds) {
        if (desired.bindings?.[id]?.instance_id !== sb.instance_id) continue;
        const old = bindings[id];
        if (old && old.instance_id !== sb.instance_id) {
          released[old.instance_id] = old.uid ?? null;
          save('released.json', released);
        }
        bindings[id] = sb;
        seen.delete(id);
        gone.delete(id);
        delete pending.sessions[id];
        delete backoff[id];
        if (ended[id] && ended[id].instance_id !== sb.instance_id) { delete ended[id]; endedChanged = true; }
      }
      if (endedChanged) writeJson('ended.json', ended);
      serverRebinds.clear();
      const knownBindings = { ...desired.bindings, ...bindings };
      if (durable && adapter.traits.sessions === 'host') {
        // Even after a missing snapshot and loss of the local cache the host session still identifies
        // the record whose archive or deletion needs to be confirmed.
        for (const a of desired.agents) if (a.session_id) knownBindings[a.id] ??= { instance_id: a.session_id };
      }
      const { snapshot, now } = await look(knownBindings);
      if (desired !== start) return;
      const observed = snapshot.instances;
      const localWakes = readWakes(desiredPath, desired.agents);
      const locallyAwake = (a) => {
        const wake = a && localWakes[a.id];
        return wake?.asleep_at && wake.asleep_at === a.asleep_at ? { ...a, asleep_at: null, last_wake_at: wake.woke_at } : a;
      };
      const unverified = new Set(observed.filter((p) => p.unverified).map((p) => p.id));
      const sleeping = new Set(desired.agents.filter((a) => a.asleep_at).map((a) => a.id));
      const expiring = new Set(desired.agents.filter((a) => isExpired(a, now) || backoff[a.id]?.expiring).map((a) => a.id));
      const kept = pruneRemoved(removed, desired.agents, now);
      if (Object.keys(kept).length !== Object.keys(removed).length) { removed = kept; writeJson('removed-paths.json', removed); }
      const ends = new Set(desired.agents.filter((a) => a.relaunch_on_exit === false && !sleeping.has(a.id)
        && !unverified.has(knownBindings[a.id]?.instance_id)).map((a) => a.id));
      const stillEnded = keepEnded(ended, desired.agents, ends);
      if (Object.keys(stillEnded).length !== Object.keys(ended).length) { ended = stillEnded; writeJson('ended.json', ended); }
      const nowReleased = letGo(released, { bindings: knownBindings, agents: desired.agents, observed });
      if (JSON.stringify(nowReleased) !== JSON.stringify(released)) { released = nowReleased; writeJson('released.json', released); }
      const leaving = retiring(desired.agents, removed);
      // Ends (spec §5.3; a removed path's agents are retired for that instead). A host that forgets: a bound
      // instance this run saw, missing now while the host answers, or the program of an agent not relaunched on
      // exit ended there, once a second look confirms it. A host that keeps a record: what it says became of a
      // bound instance it no longer shows.
      let confirmed;
      if (durable) {
        const missing = unobserved({ bindings: knownBindings, agents: desired.agents, observed,
          skip: new Set([...expiring, ...Object.keys(ended), ...Object.keys(leaving)]) });
        const fates = missing.length ? await host.fate(missing.map((x) => x.instance_id)) : {};
        if (desired !== start) return;
        confirmed = missing.filter((x) => fates[x.instance_id]).map((x) => ({ ...x, cause: 'owner', reason: fates[x.instance_id] }));
      } else {
        const watching = watch({ seen: new Map([...seen].filter(([id]) => !leaving[id])), gone, observed, exited: exitedInstances, ends, ignored: expiring, now });
        ({ seen, gone } = watching);
        confirmed = watching.confirmed;
      }
      const present = new Set(observed.flatMap((p) => [p.id, p.uid].filter(Boolean)));
      for (const id of exitedInstances) if (!present.has(id)) exitedInstances.delete(id);
      for (const c of confirmed) {
        ended[c.agent_id] = { instance_id: c.instance_id, cause: c.cause, reason: c.reason, at: now };
        if (c.cause === 'program') log(`agent ${c.agent_id} ended in ${c.instance_id}: retiring it`);
        else log(`${c.instance_id} ${c.reason === 'closed' ? 'closed by hand' : `${c.reason} in the host`}: retiring agent ${c.agent_id}`);
      }
      if (confirmed.length) writeJson('ended.json', ended);
      clearTimeout(confirmTimer);
      if (gone.size) confirmTimer = setTimeout(() => request('confirm end'), CONFIRM_MS);
      // agents of a removed path or an ended instance stay out of reconcile until the server retires them, and so
      // do those whose end awaits the second look
      const out = new Set([...Object.keys(leaving), ...Object.keys(ended), ...gone.keys()].filter((id) => !expiring.has(id)));
      const input = buildInput({ ...desired, agents: desired.agents.filter((a) => !out.has(a.id)).map(locallyAwake) }, cfg, observed, bindings,
        { now, launches: can.includes('launch'), names: adapter.names });
      const refused = new Set([...input.refused.map((r) => r.agent_id), ...out]);
      const plan = reconcile(input.desired, input.observed, input.bindings,
        { now, backoff, sleepAfter: host.sleepReady === false ? null : desired.sleep_after, can, describes });
      // an agent idle long enough is asked to sleep only when its program has nothing of its own running
      const asks = plan.actions.filter((a) => a.type === 'request_sleep');
      const quiet = new Set(asks.length ? await host.quiet(asks.map((a) => a.instance_id)) : []);
      if (desired !== start) return;
      const sleepRequests = asks.filter((a) => quiet.has(a.instance_id))
        .map((a) => ({ agent_id: a.id, instance_id: a.instance_id, uid: a.uid, sleep_after: a.sleep_after, revision: a.revision }));
      const actions = plan.actions.filter((a) => a.type !== 'request_sleep' && (a.type !== 'wake' || !localWakes[a.id]));
      const runnable = new Set(input.desired.map((d) => d.id));
      const boundTo = (a) => (bindings[a.id] || desired.bindings?.[a.id])?.instance_id;
      const held = new Set([
        ...desired.agents.filter((a) => !runnable.has(a.id)).map(boundTo).filter(Boolean),
        ...plan.conflicts.flatMap((c) => c.instance_ids),
        ...Object.keys(released),
        ...desired.agents.filter((a) => expiring.has(a.id)).map(boundTo).filter(Boolean),
      ]);
      const work = agentChanges({
        register: cfg.register, describes, agents: desired.agents.filter((a) => runnable.has(a.id)), all: desired.agents,
        observed, matches: plan.matches, held, removed, ended, ignored: expiring,
      });
      for (const kind of work.missingProfiles) {
        if (!noProfileLogged.has(kind)) { noProfileLogged.add(kind); log(`[register] no profile for kind "${kind}": its agents are not registered`); }
      }
      const changesText = JSON.stringify(work.changes);
      if (changesText !== lastChanges) { lastChanges = changesText; if (work.changes.length) log(`agent changes: ${work.changes.map((c) => `${c.op}:${c.name || c.agent_id}`).join(' ')}`); }
      if (actions.length) log(`${why}: ${actions.map(describe).join(' ')}`);
      const channelHolds = actions.filter((a) => a.type === 'sleep' || a.type === 'wake').map((a) => a.id);
      if (channelHolds.length || actions.some((a) => a.type === 'launch')) {
        // Detach configured channels before exposing a shell, and report early for slow transitions.
        const matched = Object.fromEntries(Object.entries(plan.matches).map(([id, instance_id]) => [id, { instance_id }]));
        const step = attachStep(observed, matched, new Set([...refused, ...channelHolds]));
        const inference = readers ? reportedInference(inferenceAgents(input.desired, matched, observed), usage) : {};
        link.send(buildReport({ observed, bindings: matched, conflicts: plan.conflicts, pending: { sessions: {}, results: [] }, host, getType, node, revision, links: cfg.links, inference, ...step }));
      }
      const applied = await execute(actions, {
        host, snapshot, observe: async () => (await look(bindings)).snapshot.instances,
        desired: input.desired, bindings: input.bindings, backoff, log, holdMs: knobs.holdMs, pollMs: knobs.detectPollMs,
        getAgent: (id) => serverRebinds.has(id) ? undefined : locallyAwake(desired.agents.find((a) => a.id === id)),
        sleepAfter: () => desired.sleep_after,
        channelsDetached: (id, inst) => !Object.values(attachments).some((c) => c.agent_id === id || c.instance_id === inst.id)
          && !Object.values(types).some((t) => t.blocksSleep?.({ settings: cfg.channels[t.id], instance: inst, sys })),
        recordWake: (id, asleepAt, reason) => writeWake(desiredPath, id, asleepAt, reason),
        persistDesired: () => {
          if (!desiredSaved) { writeJson('desired.json', desired); desiredSaved = true; }
        },
        beforeExpire: (nextBackoff) => { backoff = nextBackoff; writeJson('backoff.json', backoff); },
      });
      bindings = applied.bindings;
      const ids = new Set(input.desired.map((d) => d.id));
      backoff = Object.fromEntries(Object.entries(applied.backoff).filter(([id]) => ids.has(id))); // retired agents drop out
      for (const r of applied.results) log(`${r.type} ${r.agent_id} ${JSON.stringify(r.detail)}`);

      const refusal = dueRefusals(input.refused, refusals, Date.now());
      refusals = refusal.seen;
      const exit = exitResults(input.observed, Object.fromEntries(Object.entries(plan.matches).filter(([id]) => !expiring.has(id) && !sleeping.has(id))), exited);
      exited = exit.exited;
      for (const s of applied.sessions) {
        const row = desired.agents.find((a) => a.id === s.agent_id);
        if (!row || serverRebinds.has(s.agent_id)) continue;
        pending.sessions[s.agent_id] = s.session_id;
        row.session_id = s.session_id; // until the server echoes it, so the next pass does not re-record it
      }
      for (const id of Object.keys(pending.sessions)) if (!desired.agents.some((a) => a.id === id)) delete pending.sessions[id];
      queueResults(pending, [...refusal.results, ...exit.results, ...applied.results.filter((r) => r.type !== 'expired'
        || !pending.results.some((p) => p.type === 'expired' && p.agent_id === r.agent_id && p.detail.expires_at === r.detail.expires_at))]);
      writeJson('backoff.json', backoff);
      if (applied.sessions.length) { writeJson('desired.json', desired); desiredSaved = true; }

      const mutated = actions.some((a) => HOST_CHANGES.has(a.type));
      const after = mutated ? (await look(bindings)).snapshot.instances : observed;
      for (const [id, b] of Object.entries(bindings)) {
        const p = after.find((p) => p.id === b.instance_id);
        if (!isExpired(desired.agents.find((a) => a.id === id) || {}, now) && p?.uid && b.uid !== p.uid) bindings[id] = { ...b, uid: p.uid };
      }
      writeJson('bindings.json', bindings);
      // usage after the launches, so `after` has a fresh agent's session ref; readers log, never throw
      const meter = { left: PASS_BYTES };
      let inference = {};
      const usageSessions = {};
      if (readers) {
        queueUsage(pending, collectUsage(usageAgents(input.desired, bindings, after), usage, { prices: cfg.usage.prices, log, meter, usageSessions }));
        inference = collectInference(inferenceAgents(input.desired, bindings, after), usage, { log, meter });
      }
      writeJson('report.json', pending);
      // usage.json is the one large state file and most passes change nothing in it: written without indentation,
      // and only when it differs from what is on disk.
      const usageText = JSON.stringify(usage);
      if (usageText !== savedUsage) { writeJson('usage.json', usage, { compact: true }); savedUsage = usageText; }
      // watch the bound instances for hand closes and ends; one bound at the start of the pass and gone since stays watched
      if (!durable) {
        const afterById = new Map(after.map((p) => [p.id, p]));
        const watching = new Map([...seen].filter(([id]) => !expiring.has(id) && gone.has(id)));
        for (const [id, b] of Object.entries(bindings)) {
          if (expiring.has(id) || backoff[id]?.expiring) continue;
          const p = afterById.get(b.instance_id);
          if (p) watching.set(id, { instance_id: p.id, uid: p.uid ?? null, running: !!p.kind && !sleeping.has(id) });
          else if (seen.get(id)?.instance_id === b.instance_id) watching.set(id, seen.get(id));
        }
        seen = watching;
      }
      if (desired !== start) return;
      const step = attachStep(after, bindings, new Set([...refused, ...sleeping]));
      const wakeRequests = [...Object.entries(localWakes).map(([agent_id, w]) => ({ agent_id, asleep_at: w.asleep_at, reason: w.reason })), ...applied.wakeRequests];
      const frame = buildReport({ observed: after, bindings, conflicts: plan.conflicts, pending, host, getType, node, revision, links: cfg.links,
        inference, usageSessions, ...step, agentChanges: work.changes, sleepRequests, wakeRequests, limits: limits ? limits.current() : undefined });
      link.send(frame, () => { markSent(pending, frame); save('report.json', pending); });
      if (toAck !== null) { link.send({ type: 'ack', revision: toAck }); toAck = null; } // this pass applied that desired
      if (failing) { log(`passes work again${failing.more ? ` (${failing.more + 1} failed)` : ''}`); failing = null; }
    } catch (e) {
      const now = Date.now();
      if (failing?.message === e.message && now - failing.at < FAILING_EVERY_MS) failing.more += 1;
      else {
        log(`pass (${why}) failed: ${e.message}${failing?.message === e.message ? ` (as the ${failing.more + 1} before it)` : ''}`);
        failing = { message: e.message, at: now, more: 0 };
      }
    }
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(`rostr-node: ${e.message}`); process.exit(1); });
}

module.exports = { main };
