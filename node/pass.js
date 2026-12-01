'use strict';
// The node's pass policy (spec §6.3, §8.2): pure functions from what herdr shows and the cached desired
// state to reconcile input, report frames and the unsent buffer. No I/O; node/loop.js composes them with
// herdr, the server link and the state files.
const { assignHerdrNames } = require('../shared/names');
const { isKind } = require('../shared/kinds');
const { cleanCwd, cleanSession } = require('../shared/clean');
const { CHANNEL_TYPES, getChannelType } = require('./channels');
const { keyOf } = require('./usage');
const { fillLink } = require('../shared/links');
const { cleanInference } = require('../shared/inference');
const { isExpired } = require('../shared/reconcile');

const REFUSAL_REPEAT_MS = 30 * 60_000;             // keeps /health's "launch_refused in the last hour" true while it lasts
const MAX_PENDING_RESULTS = 500;                   // bound the unsent buffer while the server is unreachable
// Usage items one report carries (about 300 bytes each): the server closes a frame over 8 MiB, and a report that
// big would be sent again on every reconnect. The rest stay pending and go with the following reports.
const MAX_REPORT_USAGE = 2000;

// spec §6.3 step 2. desiredFrame = the cached `desired` frame; cfg = loadConfig(); localBindings = bindings.json.
// Returns reconcile's input plus the refusals to report. Refused agents are left out of reconcile entirely:
// this computer never acts for a space it did not accept, a profile it does not have or a kind it does not know
// (a newer server's). Folders and session references are cleaned as herdr's are (node/observe.js), so the two
// compare equal however the server spelled them, and a session never reads as an option of the agent's command.
function buildInput(desiredFrame, cfg, observed, localBindings, now = Date.now()) {
  const accepted = new Set(cfg.accepted_spaces);
  const runnable = [], refused = [];
  for (const a of desiredFrame.agents) {
    const why = !accepted.has(a.space_slug) ? { reason: 'space_not_accepted', space: a.space_slug }
      : !isExpired(a, now) && !Object.hasOwn(cfg.profiles, a.profile) ? { reason: 'unknown_profile', profile: a.profile }
      : !isKind(a.kind) ? { reason: 'unknown_kind', kind: a.kind } : null;
    if (!why) runnable.push(a);
    else if (a.enabled) refused.push({ agent_id: a.id, type: 'launch_refused', detail: why });
  }
  // bindings.json wins; the server's copy fills gaps (it survives loss of the state directory).
  const serverBindings = desiredFrame.bindings || {};
  const bindings = {};
  for (const a of runnable) {
    const b = localBindings[a.id] || serverBindings[a.id];
    if (b) bindings[a.id] = { pane_id: b.pane_id, ...(b.terminal_id && { terminal_id: b.terminal_id }) };
  }
  const boundPanes = new Set(Object.values(bindings).map((b) => b.pane_id));
  const taken = new Set(observed.filter((p) => p.agent_name && !boundPanes.has(p.pane_id)).map((p) => p.agent_name));
  const names = assignHerdrNames(runnable, taken);
  const desired = runnable.map((a) => {
    const name = names.get(a.id);
    const profile = cfg.profiles[a.profile];
    return {
      id: a.id, name, kind: a.kind, cwd: cleanCwd(a.cwd) ?? a.cwd, workspace_label: a.workspace_label || name,
      session_id: cleanSession(a.session_id), resume: a.resume, enabled: a.enabled, expires_at: a.expires_at ?? null,
      ...(a.kind === 'omp' && { revision: a.revision, sleep_after: a.sleep_after, asleep_at: a.asleep_at,
        sleep_terminal_id: a.sleep_terminal_id, last_active_at: a.last_active_at,
        last_wake_at: a.last_wake_at, created_at: a.created_at, channels: a.channels }),
      launch: profile?.argv, env: profile?.env,
    };
  });
  return { desired, bindings, refused, observed: markExited(observed, bindings, desired.filter((a) => !isExpired(a, now))) };
}

// herdr 0.8.2 has no `exited` status: when an agent exits, its pane drops back to a plain shell (no
// `agent`, name cleared). A bound pane that is now a plain shell is presented to reconcile as that agent,
// exited, so the spec's rule "matched, exited, enabled → hold, then launch" applies, and with the agent's own herdr
// name so reconcile does not try to rename a pane that hosts no agent. (An exit the node watched of an agent not
// relaunched on exit is left out of reconcile and retired instead: node/register.js watchPanes.)
function markExited(observed, bindings, desired) {
  const byId = new Map(desired.map((d) => [d.id, d]));
  const agentOn = new Map(Object.entries(bindings).map(([id, b]) => [b.pane_id, byId.get(id)]));
  return observed.map((p) => {
    const agent = agentOn.get(p.pane_id);
    return agent && !agent.asleep_at && !p.kind && !p.sleep_screen
      ? { ...p, kind: agent.kind, agent_name: agent.name, agent_status: 'exited' } : p;
  });
}

// `exited` results: once per exit, not every pass. wasExited = Set of agent ids exited at the last pass.
function exitResults(observed, matches, wasExited) {
  const byPane = new Map(observed.map((p) => [p.pane_id, p]));
  const exited = new Set(Object.entries(matches).filter(([, paneId]) => byPane.get(paneId)?.agent_status === 'exited').map(([id]) => id));
  const results = [...exited].filter((id) => !wasExited.has(id)).map((id) => ({ agent_id: id, type: 'exited', detail: { pane_id: matches[id] } }));
  return { results, exited };
}

// Report a refusal when it first appears or changes, then every 30 min while it lasts. seen: Map id → {key, at}.
function dueRefusals(refused, seen, now) {
  const next = new Map(), results = [];
  for (const r of refused) {
    const key = JSON.stringify(r.detail);
    const prev = seen.get(r.agent_id);
    const due = !prev || prev.key !== key || now - prev.at >= REFUSAL_REPEAT_MS;
    next.set(r.agent_id, due ? { key, at: now } : prev);
    if (due) results.push(r);
  }
  return { results, seen: next };
}

// spec §8.2 `report`. observed: raw herdr observation (not exit-adjusted); herdr: {session, socketPath};
// node: {name, ssh_target} for display; revision: that of the desired state this pass worked from (the server
// applies a register only from a report built on its current desired state); channelItems: configured channel
// states and channelChanges: channels added or removed by hand in herdr, both from attachStep(); agentChanges:
// register, link and retire items from node/register.js, recomputed every pass, so each repeats until desired
// shows its result.
// Instances: every pane with an agent, plus bound panes whose agent exited (kind null, status `exited`); each with
// `links` filled from links (cfg.links: name → template) when the node has [links], and `tokens`: its workspace's
// herdr tokens from observe().
// Channels: one observed herdr-pane per bound pane that has a herdr name (an exited agent has none), built by
// the herdr-pane plug-in (validate throws only on a bug here: the pass fails loudly), then channelItems.
function buildReport({ observed, bindings, conflicts, pending, herdr, node, revision, links = null, channelItems = [], channelChanges = [],
  agentChanges = [], inference = {}, sleepRequests = [], wakeRequests = [] }) {
  const agentOn = new Map(Object.entries(bindings).map(([id, b]) => [b.pane_id, id]));
  const linksFor = (p) => {
    const values = { pane_id: p.pane_id, herdr_name: p.agent_name, session: herdr.session, workspace_id: p.workspace_id };
    return Object.fromEntries(Object.entries(links).map(([name, template]) => [name, fillLink(template, values)]));
  };
  const inferenceFor = (p) => {
    const value = inference[agentOn.get(p.pane_id)];
    return value && value.pane_id === p.pane_id && value.kind === p.kind && p.session_id && value.session === p.session_id
      ? cleanInference(value.inference) : null;
  };
  const instances = observed.filter((p) => p.kind || agentOn.has(p.pane_id)).map(({ sleep_screen, sleep_probe_failed, terminal_title, ...p }) => ({
    ...p,
    address: { herdr_session: herdr.session, socket_path: herdr.socketPath, workspace_id: p.workspace_id, pane_id: p.pane_id, terminal_id: p.terminal_id },
    herdr_name: p.agent_name,
    status: sleep_screen ? 'asleep' : p.kind ? p.agent_status || 'unknown' : 'exited',
    agent_id: agentOn.get(p.pane_id) ?? null,
    inference: inferenceFor(p),
    ...(links && { links: linksFor(p) }),
  }));
  const pane = getChannelType('herdr-pane');
  const observedChannels = instances.filter((i) => i.agent_id && (i.herdr_name || i.status === 'asleep')).map((i) => {
    const config = { herdr_session: herdr.session, socket_path: herdr.socketPath, pane_id: i.pane_id, herdr_name: i.herdr_name };
    pane.validate(config);
    return { agent_id: i.agent_id, type: 'herdr-pane', source: 'observed', config, display: pane.display(config, { node }) };
  });
  return {
    type: 'report',
    revision,
    instances,
    conflicts: conflicts.map((c) => ({ agent_id: c.id, pane_ids: c.pane_ids })),
    channels: [...observedChannels, ...channelItems],
    sessions: Object.entries(pending.sessions).map(([agent_id, session_id]) => ({ agent_id, session_id })),
    channel_changes: channelChanges,
    agent_changes: agentChanges,
    results: pending.results.slice(),
    ...(sleepRequests.length && { sleep_requests: sleepRequests }),
    ...(wakeRequests.length && { wake_requests: wakeRequests }),
    usage: Object.values(pending.usage || {}).slice(0, MAX_REPORT_USAGE),
  };
}

// Drop what a delivered report carried from the unsent buffer (report.json). Sessions are latest-per-agent,
// so a newer session recorded meanwhile stays; so does a usage total that changed meanwhile; results are
// numbered, so everything up to the frame's last number was in it.
function markSent(pending, frame) {
  for (const s of frame.sessions) if (pending.sessions[s.agent_id] === s.session_id) delete pending.sessions[s.agent_id];
  for (const u of frame.usage) {
    const k = keyOf(u);
    if (JSON.stringify(pending.usage?.[k]) === JSON.stringify(u)) delete pending.usage[k];
  }
  const last = frame.results.at(-1)?.seq;
  if (last !== undefined) pending.results = pending.results.filter((r) => r.seq > last);
}

// report.usage items from node/usage: the latest total per key replaces any unsent one.
function queueUsage(pending, items) {
  pending.usage ??= {};
  for (const u of items) pending.usage[keyOf(u)] = u;
}

// Number results for the server (spec §8.2): a frame can be sent again before its delivery is confirmed,
// and the server records each number once. The counter starts from the clock (µs) so numbers keep growing
// even when report.json is lost.
function queueResults(pending, results, now = Date.now()) {
  if (!pending.seq) pending.seq = now * 1000;
  pending.results = [...pending.results, ...results.map((r) => ({ ...r, seq: ++pending.seq }))].slice(-MAX_PENDING_RESULTS);
}

// ponytail: herdr is the only launcher, so it is a constant; a launcher registry (spec §10's node/plugins.js)
// arrives with the second launcher. Channel types come from node/channels.
function helloFrame(cfg, versions, lastRevision) {
  return {
    type: 'hello', versions, plugins: ['herdr', ...Object.keys(CHANNEL_TYPES)], profiles: Object.keys(cfg.profiles),
    accepted_spaces: cfg.accepted_spaces, may_sleep: cfg.may_sleep, ssh_target: cfg.ssh_target, last_revision: lastRevision,
  };
}

module.exports = { buildInput, markExited, exitResults, dueRefusals, buildReport, markSent, queueResults, queueUsage, helloFrame, MAX_REPORT_USAGE };
