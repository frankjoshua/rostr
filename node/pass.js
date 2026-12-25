'use strict';
// The node's pass policy (spec §6.3, §8.2): pure functions from what the host shows and the cached desired
// state to reconcile input, report frames and the unsent buffer. No I/O; node/loop.js composes them with
// the host, the server link and the state files.
const { isKind } = require('../shared/kinds');
const { cleanCwd, cleanSession } = require('../shared/clean');
const { keyOf } = require('./usage');
const { fillLink } = require('../shared/links');
const { cleanInference } = require('../shared/inference');
const { isExpired } = require('../shared/reconcile');
const { PROTOCOL } = require('../shared/protocol');

const REFUSAL_REPEAT_MS = 30 * 60_000;             // keeps /health's "launch_refused in the last hour" true while it lasts
const MAX_PENDING_RESULTS = 500;                   // bound the unsent buffer while the server is unreachable
// Usage items one report carries (about 300 bytes each): the server closes a frame over 8 MiB, and a report that
// big would be sent again on every reconnect. The rest stay pending and go with the following reports.
const MAX_REPORT_USAGE = 2000;

// spec §6.3 step 2. desiredFrame = the cached `desired` frame; cfg = loadConfig(); localBindings = bindings.json.
// launches: the host can launch (its traits.can). names: how the host wants its instances named (a host adapter's
// `names(agents, taken)`: herdr's slugs, unique in a session); without one an agent's own name.
// Returns reconcile's input plus the refusals to report. Refused agents are left out of reconcile entirely:
// this computer never acts for a space it did not accept, nor, where the host launches, for a profile it does not
// have or a kind it cannot resume (a newer server's). Folders and session references are cleaned as the host's are,
// so the two compare equal however the server spelled them, and a session never reads as an option of the agent's
// command.
function buildInput(desiredFrame, cfg, observed, localBindings, { now = Date.now(), launches = true, names = null } = {}) {
  const accepted = new Set(cfg.accepted_spaces);
  const runnable = [], refused = [];
  for (const a of desiredFrame.agents) {
    const why = !accepted.has(a.space_slug) ? { reason: 'space_not_accepted', space: a.space_slug }
      : !launches ? null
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
    if (b) bindings[a.id] = { instance_id: b.instance_id, ...(b.uid && { uid: b.uid }) };
  }
  const bound = new Set(Object.values(bindings).map((b) => b.instance_id));
  const taken = new Set(observed.filter((p) => p.name && !bound.has(p.id)).map((p) => p.name));
  const named = names ? names(runnable, taken) : new Map(runnable.map((a) => [a.id, a.name]));
  const desired = runnable.map((a) => {
    const name = named.get(a.id);
    const profile = cfg.profiles[a.profile];
    return {
      id: a.id, name, kind: a.kind, cwd: cleanCwd(a.cwd) ?? a.cwd, workspace_label: a.workspace_label || name,
      session_id: cleanSession(a.session_id), resume: a.resume, enabled: a.enabled, expires_at: a.expires_at ?? null,
      ...(a.kind === 'omp' && { revision: a.revision, sleep_after: a.sleep_after, asleep_at: a.asleep_at,
        sleep_uid: a.sleep_uid, last_active_at: a.last_active_at,
        last_wake_at: a.last_wake_at, created_at: a.created_at, channels: a.channels }),
      launch: profile?.argv, env: profile?.env,
    };
  });
  return { desired, bindings, refused, observed: markExited(observed, bindings, desired.filter((a) => !isExpired(a, now))) };
}

// A host of places (herdr 0.8.2) has no `exited` status: when an agent exits, its instance drops back to a plain
// shell (no kind, name cleared). A bound instance that shows no agent is presented to reconcile as that agent,
// exited, so the spec's rule "matched, exited, enabled → hold, then launch" applies, and with the agent's own
// name so reconcile does not try to rename an instance that hosts no agent. (An exit the node watched of an agent
// not relaunched on exit is left out of reconcile and retired instead: node/ends.js watch.)
function markExited(observed, bindings, desired) {
  const byId = new Map(desired.map((d) => [d.id, d]));
  const agentOn = new Map(Object.entries(bindings).map(([id, b]) => [b.instance_id, byId.get(id)]));
  return observed.map((p) => {
    const agent = agentOn.get(p.id);
    return agent && !agent.asleep_at && !p.kind && !p.asleep
      ? { ...p, kind: agent.kind, name: agent.name, status: 'exited' } : p;
  });
}

// `exited` results: once per exit, not every pass. wasExited = Set of agent ids exited at the last pass.
function exitResults(observed, matches, wasExited) {
  const byId = new Map(observed.map((p) => [p.id, p]));
  const exited = new Set(Object.entries(matches).filter(([, instanceId]) => byId.get(instanceId)?.status === 'exited').map(([id]) => id));
  const results = [...exited].filter((id) => !wasExited.has(id)).map((id) => ({ agent_id: id, type: 'exited', detail: { instance_id: matches[id] } }));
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

// spec §8.2 `report`. observed: the host's instances (not exit-adjusted); host: the open host (channel(),
// linkValues()); getType: this host's channel types by id; node: {name, ssh_target} for display; revision: that of
// the desired state this pass worked from (the server applies a register only from a report built on its current
// desired state); channelItems: configured channel states and channelChanges: channels added or removed by hand,
// both from attachStep(); agentChanges: register, link, describe and retire items from node/register.js, recomputed
// every pass, so each repeats until desired shows its result.
// Instances: every instance with an agent, plus bound ones whose agent exited (kind null, status `exited`); each
// with `links`: the host's own for it and cfg.links (name → template, which wins) filled with the host's values,
// and `inference`: what the host says, else what the kind's reader found for this very instance, kind and session.
// Channels: one observed channel per bound instance the host has an address for (host.channel()), built by that
// type's plug-in (validate throws only on a bug here: the pass fails loudly) with its display and its label (one
// line for everyone who may see the agent), then channelItems.
// limits: what node/limits.js last read; without any the report says nothing of them and the server keeps what it has.
function buildReport({ observed, bindings, conflicts, pending, host, getType, node, revision, links = null, channelItems = [], channelChanges = [],
  agentChanges = [], inference = {}, usageSessions = {}, sleepRequests = [], wakeRequests = [], limits }) {
  const agentOn = new Map(Object.entries(bindings).map(([id, b]) => [b.instance_id, id]));
  const linksFor = (p) => {
    const values = links ? host.linkValues(p) : null;
    return { ...p.links, ...(links && Object.fromEntries(Object.entries(links).map(([name, template]) => [name, fillLink(template, values)]))) };
  };
  const inferenceFor = (p) => {
    if (p.inference) return cleanInference(p.inference);
    const value = inference[agentOn.get(p.id)];
    return value && value.instance_id === p.id && value.kind === p.kind && p.session_id && value.session === p.session_id
      ? cleanInference(value.inference) : null;
  };
  const shown = observed.filter((p) => p.kind || agentOn.has(p.id));
  const instances = shown.map((p) => ({
    id: p.id, uid: p.uid ?? null, kind: p.kind, name: p.name, cwd: p.cwd, ...(p.profile && { profile: p.profile }),
    status: p.asleep ? 'asleep' : p.kind ? p.status || 'unknown' : 'exited',
    session_id: p.session_id, workspace_label: p.workspace_label, focused: p.focused, session_mtime: p.session_mtime, tokens: p.tokens,
    agent_id: agentOn.get(p.id) ?? null,
    ...(usageSessions[agentOn.get(p.id)] && { usage_session: usageSessions[agentOn.get(p.id)] }),
    inference: inferenceFor(p),
    ...((links || p.links) && { links: linksFor(p) }),
  }));
  const observedChannels = [];
  for (const p of shown) {
    const channel = agentOn.has(p.id) ? host.channel(p) : null;
    if (!channel) continue;
    const type = getType(channel.type);
    type.validate(channel.config);
    observedChannels.push({ agent_id: agentOn.get(p.id), type: channel.type, source: 'observed', config: channel.config,
      display: type.display(channel.config, { node, instance: p }), label: type.label(channel.config, { node, instance: p }) });
  }
  return {
    type: 'report',
    revision,
    instances,
    conflicts: conflicts.map((c) => ({ agent_id: c.id, instance_ids: c.instance_ids })),
    channels: [...observedChannels, ...channelItems],
    sessions: Object.entries(pending.sessions).map(([agent_id, session_id]) => ({ agent_id, session_id })),
    channel_changes: channelChanges,
    agent_changes: agentChanges,
    results: pending.results.slice(),
    ...(sleepRequests.length && { sleep_requests: sleepRequests }),
    ...(wakeRequests.length && { wake_requests: wakeRequests }),
    ...(limits && { limits }),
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

// hello: what this node is. host: {type, id, can, describes, durable, reads} (the adapter's type and traits, the open
// host's id); channelTypes: the ids of the channel types that work on this host; versions: {node, …the host's}.
function helloFrame(cfg, { host, channelTypes, versions }, lastRevision) {
  return {
    type: 'hello', protocol: PROTOCOL, host, channel_types: channelTypes, versions, profiles: Object.keys(cfg.profiles),
    accepted_spaces: cfg.accepted_spaces, may_sleep: cfg.may_sleep, ssh_target: cfg.ssh_target, last_revision: lastRevision,
  };
}

module.exports = { buildInput, markExited, exitResults, dueRefusals, buildReport, markSent, queueResults, queueUsage, helloFrame, MAX_REPORT_USAGE };
