'use strict';
const { KINDS, isKind } = require('./kinds');
const { parseSleepAfter, sleepDelay, idleSince } = require('./sleep');

const isExpired = (agent, now) => agent.expires_at != null && Date.parse(agent.expires_at) <= now;
// What a host may be asked to do (a host adapter's traits.can).
const CAN = ['launch', 'rename', 'relabel', 'close', 'sleep'];

// Pure. No I/O, no Date.now(); time and backoff come in via opts.
// Everything is keyed by agent id; `agent.name` is what the host should call the agent's instance (the node derives it).
// An observed instance: { id, uid, kind, name, status, cwd, session_id, workspace_id, workspace_label, focused,
// session_mtime, asleep: { agent_id, asleep_at } when it shows rostr's sleep screen, unverified when what runs there
// could not be proven this pass }. A binding: { instance_id, uid }.
// can: the host's traits.can; nothing else is planned (an expiry is planned either way: without `close` the agent
// is retired and nothing is closed).
// describes: 'rostr': an instance is a place programs pass through, so it must show the agent's kind and folder,
// and one folder with one such program identifies it. 'host': an agent is its instance, whatever kind and folder it
// shows now; a folder identifies nothing.
// Reads as the spec: match by binding, then by session id, then by unique cwd; then act per agent.
function reconcile(desired, observed, bindings, { now, backoff = {}, sleepAfter = null, can = CAN, describes = 'rostr' }) {
  const byHost = describes === 'host';
  const m = {
    byId: new Map(observed.map((p) => [p.id, p])), claimed: new Set(), matches: {}, conflicts: [], actions: [], bindActions: [], expireErrors: new Map(),
    able: new Set(can),
    sameKind: byHost ? () => true : (p, agent) => p.kind === agent.kind,
    samePlace: byHost ? () => true : (p, agent) => p.kind === agent.kind && p.cwd === agent.cwd,
  };
  const screens = new Set();
  for (const p of observed) if (p.asleep) screens.add(p.asleep.agent_id);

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
  if (!byHost) for (const agent of running) matchByCwd(m, agent, observed, desired);
  m.actions.push(...m.bindActions);

  const conflicted = new Set(m.conflicts.map((c) => c.id));
  // A workspace shared by agents that want different labels keeps the label it has: each would rename it back on
  // its turn, pass after pass.
  const labels = new Map();
  for (const agent of desired) {
    const ws = m.byId.get(m.matches[agent.id])?.workspace_id;
    if (ws !== undefined) labels.set(ws, (labels.get(ws) || new Set()).add(agent.workspace_label));
  }
  for (const agent of desired) {
    if (conflicted.has(agent.id)) continue;
    const inst = m.byId.get(m.matches[agent.id]);
    if (isExpired(agent, now)) {
      m.actions.push({
        type: 'expire', id: agent.id, expires_at: agent.expires_at, instance_id: inst?.id ?? null,
        identity: inst ? { kind: inst.kind, name: inst.name, cwd: inst.cwd, session_id: inst.session_id, uid: inst.uid ?? null } : null,
        ...(m.expireErrors.has(agent.id) && { error: m.expireErrors.get(agent.id) }),
      });
    } else {
      m.actions.push(...actionsFor(m.able, agent, inst, backoff[agent.id], now, labels.get(inst?.workspace_id)?.size === 1));
      if (m.able.has('sleep') && canSleep(agent, inst, bindings[agent.id], sleepAfter, now)
        && !desired.some((d) => d.id !== agent.id && (bindings[d.id]?.instance_id === inst.id
          || (agent.session_id && d.kind === agent.kind && d.session_id === agent.session_id)))) {
        m.actions.push({ type: 'request_sleep', id: agent.id, instance_id: inst.id, uid: inst.uid,
          sleep_after: sleepDelay(sleepAfter, agent.sleep_after), revision: agent.revision });
      }
    }
  }
  const untracked = observed.filter((p) => p.kind && !m.claimed.has(p.id))
    .map((p) => ({ instance_id: p.id, kind: p.kind, name: p.name, cwd: p.cwd }));
  return { actions: m.actions, conflicts: m.conflicts, untracked, matches: m.matches };
}

const claim = (m, agent, inst) => { m.matches[agent.id] = inst.id; m.claimed.add(inst.id); };
const conflict = (m, agent, instances) => m.conflicts.push({ id: agent.id, instance_ids: instances.map((p) => p.id) });
const isConflicted = (m, agent) => m.conflicts.some((c) => c.id === agent.id);
const unclaimed = (m, observed, agent, pred) => observed.filter((p) => !m.claimed.has(p.id) && m.sameKind(p, agent) && pred(p));

// Expiration is destructive: cwd alone is never identity. A remembered uid can also identify the instance's
// now-idle shell; a session must be unique even when a binding exists.
function matchExpired(m, agent, observed, bindings, desired) {
  const binding = bindings[agent.id];
  const sessions = agent.session_id ? observed.filter((p) => m.sameKind(p, agent) && p.session_id === agent.session_id) : [];
  if (sessions.length > 1) { conflict(m, agent, sessions); return; }
  const bound = m.byId.get(binding?.instance_id) || (agent.asleep_at && observed.find((p) => p.asleep?.agent_id === agent.id));
  const sameUid = bound?.uid && (bound.uid === binding?.uid || bound.asleep?.agent_id === agent.id);
  const validBound = bound && bound.cwd === agent.cwd
    && (bound.kind === agent.kind
      ? (agent.session_id ? bound.session_id === agent.session_id : sameUid && bound.name === agent.name)
      : !bound.kind && sameUid && (!bound.asleep || bound.asleep.agent_id === agent.id));
  const inst = sessions[0] || (validBound ? bound : null);
  if (!inst && bound?.kind === agent.kind && bound.cwd === agent.cwd && !agent.session_id && !binding.uid) {
    m.expireErrors.set(agent.id, 'the bound instance has no saved uid or session identity');
  }
  if (!inst) return;
  const rivals = desired.filter((d) => d.id !== agent.id && (bindings[d.id]?.instance_id === inst.id
    || (inst.session_id && m.sameKind(inst, d) && d.session_id === inst.session_id)));
  if (rivals.length || m.claimed.has(inst.id)) { conflict(m, agent, [inst]); return; }
  claim(m, agent, inst);
}

// A sleep screen is not an agent the host detects. Match it by its own identity, or a retained uid
// after its process ended. Never claim a running replacement by cwd while asleep.
function matchSleeping(m, agent, observed, bindings, desired) {
  const binding = bindings[agent.id];
  const uid = binding?.uid || agent.sleep_uid;
  const instances = observed.filter((p) => p.asleep?.agent_id === agent.id || (p.kind === agent.kind
    && (agent.session_id ? p.session_id === agent.session_id
      : !p.session_id && p.uid === uid && p.name === agent.name)));
  if (instances.length > 1) return conflict(m, agent, instances);
  const candidate = instances[0] || (uid && observed.find((p) => !p.kind && !p.asleep && p.uid === uid));
  if (!candidate || candidate.cwd !== agent.cwd) {
    if (binding) m.actions.push({ type: 'unbind', id: agent.id });
    return;
  }
  if (m.claimed.has(candidate.id) || desired.some((d) => d.id !== agent.id && bindings[d.id]?.instance_id === candidate.id)) {
    return conflict(m, agent, [candidate]);
  }
  claim(m, agent, candidate);
  if (binding?.instance_id !== candidate.id) m.bindActions.push({ type: 'bind', id: agent.id, instance_id: candidate.id });
}

function canSleep(agent, inst, binding, global, now) {
  if (!agent.enabled || agent.kind !== 'omp' || agent.asleep_at || isExpired(agent, now)
    || !agent.resume || !agent.session_id || agent.channels?.some((c) => c.type === 'buzz')
    || !inst || inst.unverified || inst.kind !== 'omp' || inst.focused !== false || inst.cwd !== agent.cwd
    || (inst.status !== 'idle' && inst.status !== 'done') || !inst.uid
    || binding?.uid !== inst.uid || binding?.instance_id !== inst.id
    || inst.session_id !== agent.session_id) return false;
  const delay = parseSleepAfter(sleepDelay(global, agent.sleep_after));
  const since = Date.parse(idleSince(agent));
  const mtime = Date.parse(inst.session_mtime);
  return delay !== null && now - (mtime > since ? mtime : since) >= delay;
}

// Rule 1: the remembered instance is still there (as the agent's place: same kind and cwd). Otherwise forget it.
function matchByBinding(m, agent, binding) {
  if (!binding || m.matches[agent.id] || isConflicted(m, agent) || agent.asleep_at) return;
  const inst = m.byId.get(binding.instance_id);
  if (inst && m.samePlace(inst, agent) && !m.claimed.has(inst.id)) claim(m, agent, inst);
  else m.actions.push({ type: 'unbind', id: agent.id });
}

// Rule 2: the host kept the session id across a restart; a unique match is the strongest signal.
function matchBySession(m, agent, observed) {
  if (m.matches[agent.id] || isConflicted(m, agent) || agent.asleep_at || !agent.session_id) return;
  const instances = unclaimed(m, observed, agent, (p) => p.session_id === agent.session_id);
  if (instances.length === 1) { claim(m, agent, instances[0]); m.bindActions.push({ type: 'bind', id: agent.id, instance_id: instances[0].id }); }
  else if (instances.length > 1) conflict(m, agent, instances);
}

// Rule 3: exactly one instance with this kind and cwd, and no other unmatched desired agent wants the same cwd.
function matchByCwd(m, agent, observed, desired) {
  if (m.matches[agent.id] || isConflicted(m, agent) || agent.asleep_at) return;
  const instances = unclaimed(m, observed, agent, (p) => p.cwd === agent.cwd);
  const rivals = desired.filter((d) => d !== agent && !m.matches[d.id] && d.kind === agent.kind && d.cwd === agent.cwd);
  if (instances.length === 1 && rivals.length === 0) { claim(m, agent, instances[0]); m.bindActions.push({ type: 'bind', id: agent.id, instance_id: instances[0].id }); }
  else if (instances.length > 1 || (instances.length === 1 && rivals.length > 0)) conflict(m, agent, instances);
}

// The spec's action table for one desired agent and its matched instance (or none). able: what the host can be
// asked to do. relabel: the agents matched in the instance's workspace agree on its label.
function actionsFor(able, agent, inst, backoff, now, relabel) {
  if (inst?.unverified) return [];
  const actions = [];
  const label = () => {
    if (able.has('relabel') && relabel && inst.workspace_label !== agent.workspace_label) {
      actions.push({ type: 'relabel', id: agent.id, workspace_id: inst.workspace_id, label: agent.workspace_label });
    }
  };
  if (agent.asleep_at || inst?.asleep) {
    if (inst) label();
    if (!able.has('sleep')) return actions;
    if (agent.asleep_at && !inst?.asleep && (agent.enabled || inst?.kind) && (!backoff || backoff.until <= now)) {
      actions.push({ ...launchAction(agent), type: 'sleep', instance_id: inst?.id ?? null, uid: inst?.uid ?? null, asleep_at: agent.asleep_at });
    } else if (!agent.asleep_at && inst?.asleep) {
      actions.push({ ...launchAction(agent), type: 'wake', instance_id: inst.id, uid: inst.uid });
    }
    return actions;
  }
  if (inst) {
    if (able.has('rename') && inst.name !== agent.name) actions.push({ type: 'rename', id: agent.id, instance_id: inst.id, name: agent.name });
    label();
    if (inst.session_id && inst.session_id !== agent.session_id) actions.push({ type: 'record_session', id: agent.id, session_id: inst.session_id });
    if (inst.status === 'exited') {
      if (agent.enabled && able.has('launch')) actions.push(...afterHold(agent, backoff, now));
    } else if (backoff?.held) actions.push({ type: 'release', id: agent.id });
  } else if (able.has('launch') && agent.enabled && (!backoff || backoff.until <= now)) actions.push(launchAction(agent));
  return actions;
}

// An agent that exited with its instance left open (pass.js markExited) is relaunched only after a hold, so a
// person restarting it there wins instead of racing a launch elsewhere. Seen running, it is released.
// relaunch_on_exit is the node's: an exit it watched of an agent not relaunched on exit never reaches here.
const afterHold = (agent, backoff, now) =>
  !backoff?.held ? [{ type: 'hold', id: agent.id }] : backoff.until <= now ? [launchAction(agent)] : [];

// resume_args: the tail appended to the profile's argv, so the host can retry without it when the
// agent cannot resume (a session it never saved, nothing to continue in a new folder).
function launchAction(a) {
  const resume = resumeArgs(a.kind, a.resume, a.session_id);
  return {
    type: 'launch', id: a.id, name: a.name, kind: a.kind, cwd: a.cwd,
    workspace_label: a.workspace_label, argv: [...a.launch, ...resume], resume_args: resume, env: a.env || {},
  };
}

const resumeArgs = (kind, resume, session) => (!resume || !isKind(kind) ? [] : session ? KINDS[kind].resumeArgs(session) : KINDS[kind].continueArgs);

module.exports = { reconcile, isExpired, canSleep, resumeArgs, CAN };
