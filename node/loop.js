'use strict';
// "Reconcile now" is SIGUSR1, and Node opens its debugger (a local port anyone on the computer can run code
// through) on a SIGUSR1 nobody handles. So it is handled before anything else loads. One that arrives before the
// loop is ready needs nothing more: the first pass is about to run.
let onSignal = null;
process.on('SIGUSR1', () => onSignal?.());

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('smol-toml');
const { reconcile, isExpired } = require('../shared/reconcile');
const { loadConfig, readToken, timings } = require('./config');
const { readJson, writeJson, statePath, stateDir, lockLoop } = require('./state');
const { makeHerdr, socketPathFor } = require('./herdr');
const { observe } = require('./observe');
const { applyActions } = require('./apply');
const { observeScreens, readWakes, writeWake, infoFor, ompProcess } = require('./sleep-state');
const { observeSessionActivity, processTree, hasLiveJobs } = require('./sleep-activity');
const buzz = require('./channels/buzz');
const { connect } = require('./link');
const { planAttachments, runAttachments } = require('./attach');
const { buildInput, exitResults, dueRefusals, buildReport, markSent, queueResults, queueUsage, helloFrame } = require('./pass');
const { collectUsage, usageAgents, emptyState, PASS_BYTES } = require('./usage');
const { collectInference, inferenceAgents, reportedInference } = require('./usage/inference');
const { agentChanges, watchPanes, keepDesired, releasedPanes, retiring, pruneRemoved, CONFIRM_MS } = require('./register');
const sys = require('./sys');

// Session-wide subscriptions (herdr 0.8.2 accepts them all). `workspace.metadata_updated` fires only when a
// workspace's tokens change, so they reach the server within the debounce. Not subscribed: `pane.updated` fires on
// every terminal title change (spinner titles would starve the debounce), and `pane.agent_status_changed` needs a
// pane_id (and fires on title changes too), so status changes and pane tokens reach the server on the idle pass.
// `worktree.removed` arrives as {event: "worktree_removed", data: {workspace_id, workspace?, worktree: {path, …}, forced}};
// `pane.exited` as {event: "pane_exited", data: {pane_id, workspace_id}} (the pane's process died; herdr removes the pane next).
const EVENTS = ['pane.agent_detected', 'pane.exited', 'pane.closed', 'workspace.closed', 'workspace.renamed', 'workspace.metadata_updated', 'worktree.removed'];
const DEBOUNCE_MS = 2_000, IDLE_PASS_MS = 10_000;  // spec §6.3; herdr announces no session-wide status change, so this bounds status lag
const DESIRED_WAIT_MS = 15_000; // how long the first pass waits for the server's desired state before using the cached one
const HERDR_CHANGES = new Set(['launch', 'rename', 'relabel', 'expire', 'sleep_screen', 'wake_screen']);

const describe = (a) => `${a.type}:${a.name || a.label || a.pane_id || a.id}`;

function main() {
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const cfg = loadConfig();
  const knobs = timings(); // harness knobs; production sets none
  const idlePassMs = knobs.idlePassMs ?? IDLE_PASS_MS, desiredWaitMs = knobs.desiredWaitMs ?? DESIRED_WAIT_MS;
  const socketPath = path.resolve(socketPathFor(cfg.herdr_session));
  lockLoop(socketPath); // one loop per session; loop.pid identifies its holder
  const desiredPath = path.resolve(statePath('desired.json'));
  const canRunScreen = typeof process.execve === 'function';
  const launchConfigPath = path.resolve(cfg.file);
  process.on('exit', () => {
    try { if (readJson('loop.pid', null)?.pid === process.pid) fs.unlinkSync(statePath('loop.pid')); } catch { /* best effort */ }
  });
  // What this loop starts (a channel's bridge) finds herdr through the environment: this node's herdr, also when
  // `rostr-node run --session` was started from a terminal or from a pane of another session.
  process.env.HERDR_SOCKET_PATH = socketPath;
  const token = readToken(cfg);
  const herdr = makeHerdr({ socketPath });
  const versions = {
    node: require('../package.json').version,
    herdr: herdr.version(),
    plugin: TOML.parse(fs.readFileSync(path.join(__dirname, '../herdr-plugin/herdr-plugin.toml'), 'utf8')).version,
  };

  let desired = readJson('desired.json', { revision: 0, agents: [], bindings: {} });
  let desiredSaved = true;
  let bindings = readJson('bindings.json', {});
  let backoff = readJson('backoff.json', {});
  const pending = readJson('report.json', { sessions: {}, results: [], usage: {} });
  const usage = readJson('usage.json', emptyState());
  let savedUsage = null; // usage.json as last written by this run
  let attachments = readJson('attachments.json', {});
  let turnedOff = readJson('turned-off.json', {});
  // Worktrees seen removed in herdr ({checkout_path: seen_at ms}): their agents are retired, never relaunched
  // (node/register.js). Seen only while herdr runs and the client watches, like a channel turned off by hand.
  let removed = readJson('removed-worktrees.json', {});
  // Agents whose pane this run saw closed by hand ({agent_id: {pane_id, at}}): retired, never relaunched; kept
  // until desired drops them, so a client restarted before the server confirmed does not relaunch them.
  let closed = readJson('closed-panes.json', {});
  // Agents not relaunched on exit whose program this run saw end ({agent_id: {pane_id, at}}): retired, never
  // relaunched; kept like closed panes, and dropped if a person turns relaunch_on_exit back on meanwhile.
  let exits = readJson('exited-agents.json', {});
  // Panes whose agent left desired while it still ran there (retired through the API, moved away): not
  // registered again while that agent runs ({pane_id: terminal_id}; node/register.js releasedPanes).
  let released = readJson('released-panes.json', {});
  // Hand-close and exit watch for this run only (node/register.js watchPanes): bound panes seen, those that ended
  // once, and panes herdr announced exited. Empty after a restart of herdr or the client, so neither ends anything.
  let seen = new Map(), gone = new Map();
  const exitedPanes = new Set();
  const noProfileLogged = new Set();
  let lastChanges = '[]';
  // Configured channels this run of the client has seen attached: only these can be detached by hand
  // (spec §6.3). Empty after a herdr restart, so a restart is never read as a decision.
  let watched = new Set();
  let refusals = new Map(), exited = new Set(), toAck = null;
  // node.toml has no node name and `desired` carries none: display text uses the short hostname
  const node = { name: os.hostname().split('.')[0], ssh_target: cfg.ssh_target };
  const herdrInfo = { session: cfg.herdr_session, socketPath };
  let running = false, again = null, debounceTimer = null, idleTimer = null, confirmTimer = null;

  function stop(code, why) { log(`${why}; exiting`); link.close(); process.exit(code); }
  // A state file written from a socket or WebSocket handler, outside a pass: a full disk there must not end the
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

  const link = connect({
    url: cfg.ws_url, token, log,
    hello: () => helloFrame(cfg, versions, desired.revision),
    onDesired: (frame) => {
      // always the full set; revision may go down (an agent moved away), so never compare
      desired = { revision: frame.revision, agents: frame.agents, bindings: frame.bindings || {}, sleep_after: frame.sleep_after ?? null };
      desiredSaved = save('desired.json', desired);
      toAck = frame.revision;
      begin('desired');
    },
    onFatal: (e) => stop(1, `server link stopped: ${e.message}`),
  });

  herdr.subscribe(EVENTS, (ev) => {
    const gonePath = ev.event === 'worktree_removed' ? ev.data?.worktree?.path ?? ev.data?.workspace?.worktree?.checkout_path : null;
    if (typeof gonePath === 'string' && gonePath.startsWith('/')) {
      removed = { ...removed, [gonePath]: Date.now() };
      save('removed-worktrees.json', removed);
      log(`worktree removed in herdr: ${gonePath}`);
    }
    if (ev.event === 'pane_exited' && typeof ev.data?.pane_id === 'string') exitedPanes.add(ev.data.pane_id);
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => request(ev.event), DEBOUNCE_MS);
  }, (err) => stop(err ? 1 : 0, err ? `herdr subscription failed: ${err.message}` : 'herdr socket closed'));
  onSignal = () => request('signal');
  process.on('SIGTERM', () => stop(0, 'SIGTERM'));
  process.on('SIGINT', () => stop(0, 'SIGINT'));

  log(`rostr-node up: node=${cfg.node_id} server=${cfg.server} herdr=${socketPath} session=${cfg.herdr_session} state=${stateDir()}`);
  if (Object.values(knobs).some((v) => v !== undefined)) log(`timings from the environment: ${JSON.stringify(knobs)}`);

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
  // attached or detached by hand in herdr; returns the report's channel items and channel changes.
  // observed: raw snapshot; bound: {[agentId]: {pane_id}}; refused: agent ids this node will not run.
  function attachStep(observed, bound, refused) {
    const plan = planAttachments({
      desired: desired.agents, bindings: bound, observedById: new Map(observed.map((p) => [p.pane_id, p])), attachments, refused,
      watched, turnedOff,
    });
    const done = runAttachments(plan, { settings: cfg.channels, node, sys, log });
    attachments = done.attachments;
    turnedOff = done.turnedOff;
    watched = done.watched;
    writeJson('attachments.json', attachments);
    writeJson('turned-off.json', turnedOff);
    return { channelItems: done.report, channelChanges: done.changes };
  }

  async function pass(why) {
    try {
      const revision = desired.revision; // the desired state this pass works from; a push may replace it meanwhile
      const snapshot = observe(herdr.cli);
      const now = Date.now();
      const localWakes = readWakes(desiredPath, desired.agents);
      const locallyAwake = (a) => {
        const wake = a && localWakes[a.id];
        return wake?.asleep_at && wake.asleep_at === a.asleep_at ? { ...a, asleep_at: null, last_wake_at: wake.woke_at } : a;
      };
      observeScreens(snapshot.observed, bindings, desired, desiredPath);
      const knownBindings = { ...desired.bindings, ...bindings };
      if (desired.sleep_after) observeSessionActivity(snapshot.observed, knownBindings, desired.agents, now);
      const unverified = new Set(snapshot.observed.filter((p) => p.sleep_probe_failed).map((p) => p.pane_id));
      const sleeping = new Set(desired.agents.filter((a) => a.asleep_at).map((a) => a.id));
      const expiring = new Set(desired.agents.filter((a) => isExpired(a, now) || backoff[a.id]?.expiring).map((a) => a.id));
      const kept = pruneRemoved(removed, desired.agents, now);
      if (Object.keys(kept).length !== Object.keys(removed).length) { removed = kept; writeJson('removed-worktrees.json', removed); }
      const stillClosed = keepDesired(closed, desired.agents);
      if (Object.keys(stillClosed).length !== Object.keys(closed).length) { closed = stillClosed; writeJson('closed-panes.json', closed); }
      const ends = new Set(desired.agents.filter((a) => a.relaunch_on_exit === false && !sleeping.has(a.id)
        && !unverified.has(knownBindings[a.id]?.pane_id)).map((a) => a.id));
      const stillExited = keepDesired(exits, desired.agents.filter((a) => ends.has(a.id)));
      if (Object.keys(stillExited).length !== Object.keys(exits).length) { exits = stillExited; writeJson('exited-agents.json', exits); }
      const nowReleased = releasedPanes(released, { bindings, agents: desired.agents, observed: snapshot.observed });
      if (JSON.stringify(nowReleased) !== JSON.stringify(released)) { released = nowReleased; writeJson('released-panes.json', released); }
      const leaving = retiring(desired.agents, removed);
      // a bound pane this run saw, missing now while herdr answers, or the program of an agent not relaunched on exit
      // ended there: closed by hand or ended once a second look confirms it (a removed worktree's agents are retired
      // for that instead)
      const present = new Set(snapshot.observed.flatMap((p) => [p.pane_id, p.terminal_id].filter(Boolean)));
      const watch = watchPanes({ seen: new Map([...seen].filter(([id]) => !leaving[id])), gone, observed: snapshot.observed, exited: exitedPanes, ends, ignored: expiring, now });
      ({ seen, gone } = watch);
      for (const id of exitedPanes) if (!present.has(id)) exitedPanes.delete(id);
      for (const c of watch.confirmed) {
        if (c.reason === 'exited') { exits[c.agent_id] = { pane_id: c.pane_id, at: now }; log(`agent ${c.agent_id} ended in pane ${c.pane_id}: retiring it`); }
        else { closed[c.agent_id] = { pane_id: c.pane_id, at: now }; log(`pane ${c.pane_id} closed by hand: retiring agent ${c.agent_id}`); }
      }
      if (watch.confirmed.some((c) => c.reason === 'exited')) writeJson('exited-agents.json', exits);
      if (watch.confirmed.some((c) => c.reason === 'pane_closed')) writeJson('closed-panes.json', closed);
      clearTimeout(confirmTimer);
      if (gone.size) confirmTimer = setTimeout(() => request('confirm end'), CONFIRM_MS);
      // agents of a removed worktree, a closed pane or an ended program stay out of reconcile until the server
      // retires them, and so do those whose end awaits the second look
      const out = new Set([...Object.keys(leaving), ...Object.keys(closed), ...Object.keys(exits), ...gone.keys()]
        .filter((id) => !expiring.has(id)));
      const input = buildInput({ ...desired, agents: desired.agents.filter((a) => !out.has(a.id)).map(locallyAwake) }, cfg, snapshot.observed, bindings, now);
      const refused = new Set([...input.refused.map((r) => r.agent_id), ...out]);
      const plan = reconcile(input.desired, input.observed, input.bindings, { now, backoff, sleepAfter: canRunScreen ? desired.sleep_after : null });
      const sleepRequests = [];
      let jobs;
      const actions = plan.actions.filter((a) => {
        if (a.type === 'request_sleep') {
          jobs ??= processTree() || false;
          if (jobs) {
            let omp;
            try { omp = ompProcess(infoFor(herdr.cli, a.pane_id)); } catch { /* no verified foreground job */ }
            if (omp && !hasLiveJobs(jobs, omp.pid)) {
              sleepRequests.push({ agent_id: a.id, pane_id: a.pane_id, terminal_id: a.terminal_id, sleep_after: a.sleep_after, revision: a.revision });
            }
          }
          return false;
        }
        return a.type !== 'wake_screen' || !localWakes[a.id];
      });
      const runnable = new Set(input.desired.map((d) => d.id));
      const held = new Set([
        ...desired.agents.filter((a) => !runnable.has(a.id)).map((a) => (bindings[a.id] || desired.bindings?.[a.id])?.pane_id).filter(Boolean),
        ...plan.conflicts.flatMap((c) => c.pane_ids),
        ...Object.keys(released),
        ...desired.agents.filter((a) => expiring.has(a.id)).map((a) => (bindings[a.id] || desired.bindings?.[a.id])?.pane_id).filter(Boolean),
      ]);
      const work = agentChanges({
        register: cfg.register, agents: desired.agents.filter((a) => runnable.has(a.id)), all: desired.agents,
        observed: snapshot.observed, matches: plan.matches, held, removed, closed, exits, ignored: expiring,
      });
      for (const kind of work.missingProfiles) {
        if (!noProfileLogged.has(kind)) { noProfileLogged.add(kind); log(`[register] no profile for kind "${kind}": its agents are not registered`); }
      }
      const changesText = JSON.stringify(work.changes);
      if (changesText !== lastChanges) { lastChanges = changesText; if (work.changes.length) log(`agent changes: ${work.changes.map((c) => `${c.op}:${c.name || c.agent_id}`).join(' ')}`); }
      if (actions.length) log(`${why}: ${actions.map(describe).join(' ')}`);
      const channelHolds = actions.filter((a) => a.type === 'sleep_screen' || a.type === 'wake_screen').map((a) => a.id);
      if (channelHolds.length || actions.some((a) => a.type === 'launch')) {
        // Detach configured channels before exposing a shell, and report early for slow transitions.
        const matched = Object.fromEntries(Object.entries(plan.matches).map(([id, pane_id]) => [id, { pane_id }]));
        const step = attachStep(snapshot.observed, matched, new Set([...refused, ...channelHolds]));
        const inference = reportedInference(inferenceAgents(input.desired, matched, snapshot.observed), usage);
        link.send(buildReport({ observed: snapshot.observed, bindings: matched, conflicts: plan.conflicts, pending: { sessions: {}, results: [] }, herdr: herdrInfo, node, revision, links: cfg.links, inference, ...step }));
      }
      const applied = await applyActions(actions, {
        cli: herdr.cli, observed: snapshot.observed, workspaces: snapshot.workspaces,
        desired: input.desired, bindings: input.bindings, backoff, log, holdMs: knobs.holdMs, pollMs: knobs.detectPollMs,
        getAgent: (id) => locallyAwake(desired.agents.find((a) => a.id === id)),
        desiredPath, configPath: launchConfigPath, herdrSession: cfg.herdr_session, canRunScreen, sleepAfter: () => desired.sleep_after,
        channelsDetached: (id, pane) => !Object.values(attachments).some((c) => c.agent_id === id || c.pane_id === pane.pane_id)
          && !buzz.blocksSleep({ settings: cfg.channels.buzz, instance: pane, sys }),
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
        pending.sessions[s.agent_id] = s.session_id;
        const row = desired.agents.find((a) => a.id === s.agent_id);
        if (row) row.session_id = s.session_id; // until the server echoes it, so the next pass does not re-record it
      }
      queueResults(pending, [...refusal.results, ...exit.results, ...applied.results.filter((r) => r.type !== 'expired'
        || !pending.results.some((p) => p.type === 'expired' && p.agent_id === r.agent_id && p.detail.expires_at === r.detail.expires_at))]);
      writeJson('backoff.json', backoff);
      if (applied.sessions.length) { writeJson('desired.json', desired); desiredSaved = true; }

      const mutated = actions.some((a) => HERDR_CHANGES.has(a.type));
      const after = mutated ? observe(herdr.cli).observed : snapshot.observed;
      if (mutated) observeScreens(after, bindings, desired, desiredPath);
      if (mutated && desired.sleep_after) observeSessionActivity(after, bindings, desired.agents, Date.now());
      for (const [id, b] of Object.entries(bindings)) {
        const p = after.find((p) => p.pane_id === b.pane_id);
        if (!isExpired(desired.agents.find((a) => a.id === id) || {}, now) && p?.terminal_id && b.terminal_id !== p.terminal_id) bindings[id] = { ...b, terminal_id: p.terminal_id };
      }
      writeJson('bindings.json', bindings);
      // usage after the launches, so `after` has a fresh agent's session ref; readers log, never throw
      const meter = { left: PASS_BYTES };
      queueUsage(pending, collectUsage(usageAgents(input.desired, bindings, after), usage, { prices: cfg.usage.prices, log, meter }));
      const inference = collectInference(inferenceAgents(input.desired, bindings, after), usage, { log, meter });
      writeJson('report.json', pending);
      // usage.json is the one large state file and most passes change nothing in it: written without indentation,
      // and only when it differs from what is on disk.
      const usageText = JSON.stringify(usage);
      if (usageText !== savedUsage) { writeJson('usage.json', usage, { compact: true }); savedUsage = usageText; }
      // watch the bound panes for hand closes and ends; one bound at the start of the pass and gone since stays watched
      const afterById = new Map(after.map((p) => [p.pane_id, p]));
      const watching = new Map([...seen].filter(([id]) => !expiring.has(id) && gone.has(id)));
      for (const [id, b] of Object.entries(bindings)) {
        if (expiring.has(id) || backoff[id]?.expiring) continue;
        const p = afterById.get(b.pane_id);
        if (p) watching.set(id, { pane_id: p.pane_id, terminal_id: p.terminal_id ?? null, running: !!p.kind && !sleeping.has(id) });
        else if (seen.get(id)?.pane_id === b.pane_id) watching.set(id, seen.get(id));
      }
      seen = watching;
      const step = attachStep(after, bindings, new Set([...refused, ...sleeping]));
      const wakeRequests = [...Object.entries(localWakes).map(([agent_id, w]) => ({ agent_id, asleep_at: w.asleep_at, reason: w.reason })), ...applied.wakeRequests];
      const frame = buildReport({ observed: after, bindings, conflicts: plan.conflicts, pending, herdr: herdrInfo, node, revision, links: cfg.links,
        inference, ...step, agentChanges: work.changes, sleepRequests, wakeRequests });
      link.send(frame, () => { markSent(pending, frame); save('report.json', pending); });
      if (toAck !== null) { link.send({ type: 'ack', revision: toAck }); toAck = null; } // this pass applied that desired
    } catch (e) {
      log(`pass (${why}) failed: ${e.message}`);
    }
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`rostr-node: ${e.message}`); process.exit(1); }
}

module.exports = { main };
