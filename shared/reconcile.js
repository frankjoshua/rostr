'use strict';
const { KINDS } = require('./kinds');
const { parseSleepAfter, sleepDelay, idleSince } = require('./sleep');

const isExpired = (agent, now) => agent.expires_at != null && Date.parse(agent.expires_at) <= now;

// Pure. No I/O, no Date.now(); time and backoff come in via opts.
// Everything is keyed by agent id; `agent.name` is the herdr name the node derived (shared/names.js).
// Reads as the spec: match by binding, then by session id, then by unique cwd; then act per agent.
function reconcile(desired, observed, bindings, { now, backoff = {}, sleepAfter = null }) {
  const m = { byPane: new Map(observed.map((p) => [p.pane_id, p])), claimed: new Set(), matches: {}, conflicts: [], actions: [], bindActions: [], expireErrors: new Map() };
  const screens = new Set();
  for (const p of observed) if (p.sleep_screen) screens.add(p.sleep_screen.agent_id);

  const expired = desired.filter((a) => isExpired(a, now));
  const running = desired.filter((a) => !isExpired(a, now));
  for (const agent of expired) matchExpired(m, agent, observed, bindings, desired);
  for (const agent of running) {
    if (agent.asleep_at || screens.has(agent.id)) {
      matchSleeping(m, agent, observed, bindings, desired);
    } else if (agent.kind === 'omp' && sleepDelay(sleepAfter, agent.sleep_after) && agent.session_id) {
      const copies = observed.filter((p) => p.kind === agent.kind && p.session_id === agent.session_id);
      if (copies.length > 1) conflict(m, agent, copies);
    }
  }
  for (const agent of running) matchByBinding(m, agent, bindings[agent.id]);
  for (const agent of running) matchBySession(m, agent, observed);
  for (const agent of running) matchByCwd(m, agent, observed, desired);
  m.actions.push(...m.bindActions);

  const conflicted = new Set(m.conflicts.map((c) => c.id));
  // A workspace shared by agents that want different labels keeps the label it has: each would rename it back on
  // its turn, pass after pass.
  const labels = new Map();
  for (const agent of desired) {
    const ws = m.byPane.get(m.matches[agent.id])?.workspace_id;
    if (ws !== undefined) labels.set(ws, (labels.get(ws) || new Set()).add(agent.workspace_label));
  }
  for (const agent of desired) {
    if (conflicted.has(agent.id)) continue;
    const pane = m.byPane.get(m.matches[agent.id]);
    if (isExpired(agent, now)) {
      m.actions.push({
        type: 'expire', id: agent.id, expires_at: agent.expires_at, pane_id: pane?.pane_id ?? null,
        identity: pane ? { kind: pane.kind, agent_name: pane.agent_name, cwd: pane.cwd, session_id: pane.session_id, terminal_id: pane.terminal_id ?? null } : null,
        ...(m.expireErrors.has(agent.id) && { error: m.expireErrors.get(agent.id) }),
      });
    } else {
      m.actions.push(...actionsFor(agent, pane, backoff[agent.id], now, labels.get(pane?.workspace_id)?.size === 1));
      if (canSleep(agent, pane, bindings[agent.id], sleepAfter, now)
        && !desired.some((d) => d.id !== agent.id && (bindings[d.id]?.pane_id === pane.pane_id
          || (agent.session_id && d.kind === agent.kind && d.session_id === agent.session_id)))) {
        m.actions.push({ type: 'request_sleep', id: agent.id, pane_id: pane.pane_id, terminal_id: pane.terminal_id,
          sleep_after: sleepDelay(sleepAfter, agent.sleep_after), revision: agent.revision });
      }
    }
  }
  const untracked = observed.filter((p) => p.kind && !m.claimed.has(p.pane_id))
    .map((p) => ({ pane_id: p.pane_id, kind: p.kind, agent_name: p.agent_name, cwd: p.cwd }));
  return { actions: m.actions, conflicts: m.conflicts, untracked, matches: m.matches };
}

const claim = (m, agent, pane) => { m.matches[agent.id] = pane.pane_id; m.claimed.add(pane.pane_id); };
const conflict = (m, agent, panes) => m.conflicts.push({ id: agent.id, pane_ids: panes.map((p) => p.pane_id) });
const isConflicted = (m, agent) => m.conflicts.some((c) => c.id === agent.id);
const unclaimed = (m, observed, agent, pred) => observed.filter((p) => !m.claimed.has(p.pane_id) && p.kind === agent.kind && pred(p));

// Expiration is destructive: cwd alone is never identity. A remembered terminal can also identify its
// now-idle shell; a native session must be unique even when a binding exists.
function matchExpired(m, agent, observed, bindings, desired) {
  const binding = bindings[agent.id];
  const sessions = agent.session_id ? observed.filter((p) => p.kind === agent.kind && p.session_id === agent.session_id) : [];
  if (sessions.length > 1) { conflict(m, agent, sessions); return; }
  const bound = m.byPane.get(binding?.pane_id) || (agent.asleep_at && observed.find((p) => p.sleep_screen?.agent_id === agent.id));
  const sameTerminal = bound?.terminal_id && (bound.terminal_id === binding?.terminal_id || bound.sleep_screen?.agent_id === agent.id);
  const validBound = bound && bound.cwd === agent.cwd
    && (bound.kind === agent.kind
      ? (agent.session_id ? bound.session_id === agent.session_id : sameTerminal && bound.agent_name === agent.name)
      : !bound.kind && sameTerminal && (!bound.sleep_screen || bound.sleep_screen.agent_id === agent.id));
  const pane = sessions[0] || (validBound ? bound : null);
  if (!pane && bound?.kind === agent.kind && bound.cwd === agent.cwd && !agent.session_id && !binding.terminal_id) {
    m.expireErrors.set(agent.id, 'the bound pane has no saved terminal or native session identity');
  }
  if (!pane) return;
  const rivals = desired.filter((d) => d.id !== agent.id && (bindings[d.id]?.pane_id === pane.pane_id
    || (pane.session_id && d.kind === pane.kind && d.session_id === pane.session_id)));
  if (rivals.length || m.claimed.has(pane.pane_id)) { conflict(m, agent, [pane]); return; }
  claim(m, agent, pane);
}

// A sleep screen is not a herdr agent. Match it by its own identity, or a retained terminal
// after its process ended. Never claim a running replacement by cwd while asleep.
function matchSleeping(m, agent, observed, bindings, desired) {
  const binding = bindings[agent.id];
  const terminal = binding?.terminal_id || agent.sleep_terminal_id;
  const panes = observed.filter((p) => p.sleep_screen?.agent_id === agent.id || (p.kind === agent.kind
    && (agent.session_id ? p.session_id === agent.session_id
      : !p.session_id && p.terminal_id === terminal && p.agent_name === agent.name)));
  if (panes.length > 1) return conflict(m, agent, panes);
  const candidate = panes[0] || (terminal && observed.find((p) => !p.kind && !p.sleep_screen && p.terminal_id === terminal));
  if (!candidate || candidate.cwd !== agent.cwd) {
    if (binding) m.actions.push({ type: 'unbind', id: agent.id });
    return;
  }
  if (m.claimed.has(candidate.pane_id) || desired.some((d) => d.id !== agent.id && bindings[d.id]?.pane_id === candidate.pane_id)) {
    return conflict(m, agent, [candidate]);
  }
  claim(m, agent, candidate);
  if (binding?.pane_id !== candidate.pane_id) m.bindActions.push({ type: 'bind', id: agent.id, pane_id: candidate.pane_id });
}

function canSleep(agent, pane, binding, global, now) {
  if (!agent.enabled || agent.kind !== 'omp' || agent.asleep_at || isExpired(agent, now)
    || !agent.resume || !agent.session_id || agent.channels?.some((c) => c.type === 'buzz')
    || !pane || pane.sleep_probe_failed || pane.kind !== 'omp' || pane.focused !== false || pane.cwd !== agent.cwd
    || (pane.agent_status !== 'idle' && pane.agent_status !== 'done') || !pane.terminal_id
    || binding?.terminal_id !== pane.terminal_id || binding?.pane_id !== pane.pane_id
    || pane.session_id !== agent.session_id) return false;
  const delay = parseSleepAfter(sleepDelay(global, agent.sleep_after));
  const since = Date.parse(idleSince(agent));
  const mtime = Date.parse(pane.session_mtime);
  return delay !== null && now - (mtime > since ? mtime : since) >= delay;
}

// Rule 1: the remembered pane is still there with the same kind and cwd. Otherwise forget it.
function matchByBinding(m, agent, binding) {
  if (!binding || m.matches[agent.id] || isConflicted(m, agent) || agent.asleep_at) return;
  const pane = m.byPane.get(binding.pane_id);
  if (pane && pane.kind === agent.kind && pane.cwd === agent.cwd && !m.claimed.has(pane.pane_id)) claim(m, agent, pane);
  else m.actions.push({ type: 'unbind', id: agent.id });
}

// Rule 2: herdr kept the native session id across restart; a unique match is the strongest signal.
function matchBySession(m, agent, observed) {
  if (m.matches[agent.id] || isConflicted(m, agent) || agent.asleep_at || !agent.session_id) return;
  const panes = unclaimed(m, observed, agent, (p) => p.session_id === agent.session_id);
  if (panes.length === 1) { claim(m, agent, panes[0]); m.bindActions.push({ type: 'bind', id: agent.id, pane_id: panes[0].pane_id }); }
  else if (panes.length > 1) conflict(m, agent, panes);
}

// Rule 3: exactly one pane with this kind and cwd, and no other unmatched desired agent wants the same cwd.
function matchByCwd(m, agent, observed, desired) {
  if (m.matches[agent.id] || isConflicted(m, agent) || agent.asleep_at) return;
  const panes = unclaimed(m, observed, agent, (p) => p.cwd === agent.cwd);
  const rivals = desired.filter((d) => d !== agent && !m.matches[d.id] && d.kind === agent.kind && d.cwd === agent.cwd);
  if (panes.length === 1 && rivals.length === 0) { claim(m, agent, panes[0]); m.bindActions.push({ type: 'bind', id: agent.id, pane_id: panes[0].pane_id }); }
  else if (panes.length > 1 || (panes.length === 1 && rivals.length > 0)) conflict(m, agent, panes);
}

// The spec's action table for one desired agent and its matched pane (or none). relabel: the agents matched in
// the pane's workspace agree on its label.
function actionsFor(agent, pane, backoff, now, relabel) {
  if (pane?.sleep_probe_failed) return [];
  const actions = [];
  if (agent.asleep_at || pane?.sleep_screen) {
    if (pane && relabel && pane.workspace_label !== agent.workspace_label) {
      actions.push({ type: 'relabel', id: agent.id, workspace_id: pane.workspace_id, label: agent.workspace_label });
    }
    if (agent.asleep_at && !pane?.sleep_screen && (agent.enabled || pane?.kind) && (!backoff || backoff.until <= now)) {
      actions.push({ ...launchAction(agent), type: 'sleep_screen', pane_id: pane?.pane_id ?? null, terminal_id: pane?.terminal_id ?? null,
        asleep_at: agent.asleep_at });
    } else if (!agent.asleep_at && pane?.sleep_screen) {
      actions.push({ ...launchAction(agent), type: 'wake_screen', pane_id: pane.pane_id, terminal_id: pane.terminal_id });
    }
    return actions;
  }
  if (pane) {
    if (pane.agent_name !== agent.name) actions.push({ type: 'rename', id: agent.id, pane_id: pane.pane_id, name: agent.name });
    if (relabel && pane.workspace_label !== agent.workspace_label) actions.push({ type: 'relabel', id: agent.id, workspace_id: pane.workspace_id, label: agent.workspace_label });
    if (pane.session_id && pane.session_id !== agent.session_id) actions.push({ type: 'record_session', id: agent.id, session_id: pane.session_id });
    if (pane.agent_status === 'exited') {
      if (agent.enabled) actions.push(...afterHold(agent, backoff, now));
    } else if (backoff?.held) actions.push({ type: 'release', id: agent.id });
  } else if (agent.enabled && (!backoff || backoff.until <= now)) actions.push(launchAction(agent));
  return actions;
}

// An agent that exited with its pane left open (pass.js markExited) is relaunched only after a hold, so a
// person restarting it in that pane wins instead of racing a launch elsewhere. Seen running, it is released.
// relaunch_on_exit is the node's: an exit it watched of an agent not relaunched on exit never reaches here.
const afterHold = (agent, backoff, now) =>
  !backoff?.held ? [{ type: 'hold', id: agent.id }] : backoff.until <= now ? [launchAction(agent)] : [];

// resume_args: the tail appended to the profile's argv, so the launcher can retry without it when the
// agent cannot resume (a session it never saved, nothing to continue in a new folder).
function launchAction(a) {
  const resume = resumeArgs(a.kind, a.resume, a.session_id);
  return {
    type: 'launch', id: a.id, name: a.name, kind: a.kind, cwd: a.cwd,
    workspace_label: a.workspace_label, argv: [...a.launch, ...resume], resume_args: resume, env: a.env || {},
  };
}

const resumeArgs = (kind, resume, session) => !resume ? [] : session ? KINDS[kind].resumeArgs(session) : KINDS[kind].continueArgs;

module.exports = { reconcile, isExpired, canSleep, resumeArgs };
