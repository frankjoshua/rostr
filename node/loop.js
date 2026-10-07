'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('smol-toml');
const { reconcile } = require('../shared/reconcile');
const { loadConfig, readToken } = require('./config');
const { readJson, writeJson, statePath } = require('./state');
const { makeHerdr, socketPathFor } = require('./herdr');
const { observe } = require('./observe');
const { applyActions } = require('./apply');
const { connect } = require('./link');
const { planAttachments, runAttachments } = require('./attach');
const { buildInput, exitResults, dueRefusals, buildReport, markSent, queueResults, queueUsage, helloFrame } = require('./pass');
const { collectUsage, usageAgents, emptyState } = require('./usage');
const { workerChanges, retiring, pruneRemoved } = require('./workers');
const sys = require('./sys');

// herdr 0.8.2 accepts these as session-wide subscriptions; `pane.agent_status_changed` needs a pane_id,
// so status changes reach the server on the next 30 s pass instead. `worktree.removed` arrives as
// {event: "worktree_removed", data: {workspace_id, workspace?, worktree: {path, …}, forced}}.
const EVENTS = ['pane.agent_detected', 'pane.exited', 'pane.closed', 'workspace.renamed', 'worktree.removed'];
const DEBOUNCE_MS = 2_000, IDLE_PASS_MS = 30_000;  // spec §6.3
const HERDR_CHANGES = new Set(['launch', 'rename', 'relabel']);

const describe = (a) => `${a.type}:${a.name || a.label || a.pane_id || a.id}`;

function main() {
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const cfg = loadConfig();
  const token = readToken(cfg);
  const socketPath = process.env.HERDR_SOCKET_PATH || socketPathFor(cfg.herdr_session);
  const herdr = makeHerdr({ socketPath });
  const versions = {
    node: require('../package.json').version,
    herdr: herdr.version(),
    plugin: TOML.parse(fs.readFileSync(path.join(__dirname, '../herdr-plugin/herdr-plugin.toml'), 'utf8')).version,
  };

  writeJson('loop.pid', { pid: process.pid, socket: socketPath, since: new Date().toISOString() });
  process.on('exit', () => {
    try { if (readJson('loop.pid', null)?.pid === process.pid) fs.unlinkSync(statePath('loop.pid')); } catch { /* best effort */ }
  });

  let desired = readJson('desired.json', { revision: 0, agents: [], bindings: {} });
  let bindings = readJson('bindings.json', {});
  let backoff = readJson('backoff.json', {});
  const pending = readJson('report.json', { sessions: {}, results: [], usage: {} });
  const usage = readJson('usage.json', emptyState());
  let attachments = readJson('attachments.json', {});
  let turnedOff = readJson('turned-off.json', {});
  // Worktrees seen removed in herdr ({checkout_path: seen_at ms}): their agents are retired, never relaunched
  // (node/workers.js). Seen only while herdr runs and the client watches, like a channel turned off by hand.
  let removed = readJson('removed-worktrees.json', {});
  const noProfileLogged = new Set();
  let lastChanges = '[]';
  // Configured channels this run of the client has seen attached: only these can be detached by hand
  // (spec §6.3). Empty after a herdr restart, so a restart is never read as a decision.
  let watched = new Set();
  let refusals = new Map(), exited = new Set(), toAck = null;
  // node.toml has no node name and `desired` carries none: display text uses the short hostname
  const node = { name: os.hostname().split('.')[0], ssh_target: cfg.ssh_target };
  const herdrInfo = { session: cfg.herdr_session, socketPath };
  let running = false, again = null, debounceTimer = null, idleTimer = null;

  function stop(code, why) { log(`${why}; exiting`); link.close(); process.exit(code); }

  const link = connect({
    url: cfg.ws_url, token, log,
    hello: () => helloFrame(cfg, versions, desired.revision),
    onDesired: (frame) => {
      // always the full set; revision may go down (an agent moved away), so never compare
      desired = { revision: frame.revision, agents: frame.agents, bindings: frame.bindings || {} };
      writeJson('desired.json', desired);
      toAck = frame.revision;
      request('desired');
    },
    onFatal: (e) => stop(1, `server link stopped: ${e.message}`),
  });

  herdr.subscribe(EVENTS, (ev) => {
    const gone = ev.event === 'worktree_removed' ? ev.data?.worktree?.path ?? ev.data?.workspace?.worktree?.checkout_path : null;
    if (typeof gone === 'string' && gone.startsWith('/')) {
      removed = { ...removed, [gone]: Date.now() };
      writeJson('removed-worktrees.json', removed);
      log(`worktree removed in herdr: ${gone}`);
    }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => request(ev.event), DEBOUNCE_MS);
  }, (err) => stop(err ? 1 : 0, err ? `herdr subscription failed: ${err.message}` : 'herdr socket closed'));
  process.on('SIGUSR1', () => request('signal'));
  process.on('SIGTERM', () => stop(0, 'SIGTERM'));
  process.on('SIGINT', () => stop(0, 'SIGINT'));

  log(`rostr-node up: node=${cfg.node_id} server=${cfg.server} herdr=${socketPath} session=${cfg.herdr_session}`);
  request('startup');

  // One pass at a time; requests during a pass coalesce into one more pass.
  async function request(why) {
    if (running) { again = why; return; }
    running = true;
    clearTimeout(idleTimer);
    try {
      await pass(why);
      while (again) { const next = again; again = null; await pass(next); }
    } finally {
      running = false;
      idleTimer = setTimeout(() => request('timer'), IDLE_PASS_MS);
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
      const snapshot = observe(herdr.cli);
      const kept = pruneRemoved(removed, desired.agents, Date.now());
      if (Object.keys(kept).length !== Object.keys(removed).length) { removed = kept; writeJson('removed-worktrees.json', removed); }
      // agents of a removed worktree stay out of reconcile until the server retires them
      const leaving = retiring(desired.agents, removed);
      const input = buildInput({ ...desired, agents: desired.agents.filter((a) => !leaving[a.id]) }, cfg, snapshot.observed, bindings);
      const refused = new Set([...input.refused.map((r) => r.agent_id), ...Object.keys(leaving)]);
      const plan = reconcile(input.desired, input.observed, input.bindings, { now: Date.now(), backoff });
      const runnable = new Set(input.desired.map((d) => d.id));
      const held = new Set(desired.agents.filter((a) => !runnable.has(a.id))
        .map((a) => (bindings[a.id] || desired.bindings?.[a.id])?.pane_id).filter(Boolean));
      const work = workerChanges({
        workers: cfg.workers, agents: desired.agents.filter((a) => runnable.has(a.id)), all: desired.agents,
        observed: snapshot.observed, matches: plan.matches, held, removed,
      });
      for (const kind of work.missingProfiles) {
        if (!noProfileLogged.has(kind)) { noProfileLogged.add(kind); log(`[workers] no profile for kind "${kind}": its worktree agents are not registered`); }
      }
      const changesText = JSON.stringify(work.changes);
      if (changesText !== lastChanges) { lastChanges = changesText; if (work.changes.length) log(`agent changes: ${work.changes.map((c) => `${c.op}:${c.name || c.agent_id}`).join(' ')}`); }
      if (plan.actions.length) log(`${why}: ${plan.actions.map(describe).join(' ')}`);
      if (plan.actions.some((a) => a.type === 'launch')) {
        // A launch waits up to 90 s per agent: first tell the server what is down now, with its channels
        // detached. State only; sessions and results go in the pass's final report.
        const matched = Object.fromEntries(Object.entries(plan.matches).map(([id, pane_id]) => [id, { pane_id }]));
        const step = attachStep(snapshot.observed, matched, refused);
        link.send(buildReport({ observed: snapshot.observed, bindings: matched, conflicts: plan.conflicts, pending: { sessions: {}, results: [] }, herdr: herdrInfo, node, ...step }));
      }
      const applied = await applyActions(plan.actions, {
        cli: herdr.cli, observed: snapshot.observed, workspaces: snapshot.workspaces,
        desired: input.desired, bindings: input.bindings, backoff, log,
      });
      bindings = applied.bindings;
      const ids = new Set(input.desired.map((d) => d.id));
      backoff = Object.fromEntries(Object.entries(applied.backoff).filter(([id]) => ids.has(id))); // retired agents drop out
      for (const r of applied.results) log(`${r.type} ${r.agent_id} ${JSON.stringify(r.detail)}`);

      const refusal = dueRefusals(input.refused, refusals, Date.now());
      refusals = refusal.seen;
      const exit = exitResults(input.observed, plan.matches, exited);
      exited = exit.exited;
      for (const s of applied.sessions) {
        pending.sessions[s.agent_id] = s.session_id;
        const row = desired.agents.find((a) => a.id === s.agent_id);
        if (row) row.session_id = s.session_id; // until the server echoes it, so the next pass does not re-record it
      }
      queueResults(pending, [...refusal.results, ...exit.results, ...applied.results]);
      writeJson('bindings.json', bindings);
      writeJson('backoff.json', backoff);
      if (applied.sessions.length) writeJson('desired.json', desired);

      const seen = plan.actions.some((a) => HERDR_CHANGES.has(a.type)) ? observe(herdr.cli).observed : snapshot.observed;
      // usage after the launches, so `seen` has a fresh agent's session ref; readers log, never throw
      queueUsage(pending, collectUsage(usageAgents(input.desired, bindings, seen), usage, { prices: cfg.usage.prices, log }));
      writeJson('report.json', pending);
      writeJson('usage.json', usage);
      const step = attachStep(seen, bindings, refused);
      const frame = buildReport({ observed: seen, bindings, conflicts: plan.conflicts, pending, herdr: herdrInfo, node, ...step, agentChanges: work.changes });
      link.send(frame, () => { markSent(pending, frame); writeJson('report.json', pending); });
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
