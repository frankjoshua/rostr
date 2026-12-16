'use strict';
// Ends (spec §5.3): how the node learns that an instance stopped being an agent's place, from what the host shows
// and announces. Pure; node/loop.js keeps the state (removed-paths.json, ended.json, released.json) and logs.
// The policy that follows from an end is node/register.js's (the retire items) and the server's.

const KEEP_REMOVED_MS = 7 * 24 * 3600_000;
const CONFIRM_MS = 3_000; // a watched end (instance missing, program ended) lasting this long, the host answering throughout

const under = (cwd, root) => typeof cwd === 'string' && (cwd === root || cwd.startsWith(`${root}/`));
const removedRoot = (cwd, removed) => Object.keys(removed).find((root) => under(cwd, root)) ?? null;

// removed = {path: {at, reason}}: working folders the host announced removed (herdr: a worktree). Agents (desired
// rows) whose cwd is in one: the server retires them on the next report; until then they are never launched.
// Returns {agent_id: path}.
function retiring(agents, removed) {
  const out = {};
  for (const a of agents) {
    const root = removedRoot(a.cwd, removed);
    if (root) out[a.id] = root;
  }
  return out;
}

// A removed path stays while a desired agent is still in it (the retire has not shown in desired yet), for
// at most 7 days.
function pruneRemoved(removed, agents, now) {
  return Object.fromEntries(Object.entries(removed)
    .filter(([root, r]) => now - r.at < KEEP_REMOVED_MS && agents.some((a) => under(a.cwd, root))));
}

// Witnessed ends, on a host that forgets what ended (traits.durable false): the bound instances this run of the
// client watches. seen: Map agent_id → {instance_id, uid, running} of bound instances this run observed (running:
// its agent ran there then); gone: Map agent_id → {instance_id, uid, running, reason, at} of those that ended at an
// earlier observation; observed: the host's instances now (one whose id changed keeps its uid); exited: Set of
// instance ids the host announced exited this run (the instance's process died); ends: Set of agent ids whose
// program ending retires them (relaunch_on_exit false).
// - A seen instance missing without an exit was closed by its owner (cause owner, reason closed).
// - An agent of `ends` seen running whose instance now runs no agent (it quit, the instance stays) or is missing
//   after an exit (it died with its instance) ended (cause program, reason exited). Any other exit is forgotten:
//   reconcile holds and relaunches it.
// Either is confirmed once it still holds CONFIRM_MS later: the host answered both observations, so it was not
// shutting down. A restart or a client that was not watching starts with nothing seen, so neither can end anything.
// Returns {seen, gone, confirmed: [{agent_id, instance_id, cause, reason}]}; the caller adds this pass's bound
// instances to seen.
function watch({ seen, gone, observed, exited, ends = new Set(), ignored = new Set(), now, confirmMs = CONFIRM_MS }) {
  const instances = new Map();
  for (const p of observed) { instances.set(p.id, p); if (p.uid) instances.set(p.uid, p); }
  const nextSeen = new Map(), nextGone = new Map(), confirmed = [];
  for (const [agentId, was] of seen) {
    if (ignored.has(agentId)) continue;
    const p = instances.get(was.instance_id) ?? (was.uid ? instances.get(was.uid) : undefined);
    const before = gone.get(agentId);
    const ending = was.running && ends.has(agentId);
    let reason;
    if (p) {
      if (p.kind || !ending) { nextSeen.set(agentId, was); continue; }
      reason = 'exited';
    } else if (exited.has(was.instance_id) || before?.reason === 'exited') {
      if (!ending) continue;
      reason = 'exited';
    } else reason = 'closed';
    const since = before?.instance_id === was.instance_id && before.reason === reason ? before.at : now;
    if (now - since >= confirmMs) {
      confirmed.push({ agent_id: agentId, instance_id: was.instance_id, cause: reason === 'exited' ? 'program' : 'owner', reason });
      continue;
    }
    nextGone.set(agentId, { ...was, reason, at: since });
    nextSeen.set(agentId, was);
  }
  return { seen: nextSeen, gone: nextGone, confirmed };
}

// Recorded ends, on a host that keeps a record (traits.durable): the agents whose bound instance is no longer
// observed, for host.fate() to say what became of each. bindings: {agent_id: {instance_id}}; agents: desired rows.
// Returns [{agent_id, instance_id}].
function unobserved({ bindings, agents, observed, skip = new Set() }) {
  const present = new Set(observed.map((p) => p.id));
  return agents.filter((a) => !skip.has(a.id) && bindings[a.id] && !present.has(bindings[a.id].instance_id))
    .map((a) => ({ agent_id: a.id, instance_id: bindings[a.id].instance_id }));
}

// An end stays in ended.json ({agent_id: {instance_id, cause, reason, at}}) until `agents` (desired rows) no longer
// has its agent; a program's end only while that still retires the agent (`ends`: someone may turn relaunch_on_exit
// back on meanwhile).
const keepEnded = (ended, agents, ends) => Object.fromEntries(Object.entries(ended)
  .filter(([id, e]) => agents.some((a) => a.id === id) && (e.cause !== 'program' || ends.has(id))));

// Instances let go: an agent that left desired while bound (retired through the API, moved to another computer,
// expired on a host that closes nothing) leaves its program in its instance; that instance is not registered again
// while the same one (by uid) still runs an agent (released.json: {instance_id: uid}). Once that agent exits, a new
// one started there registers. An instance actively bound to a surviving desired agent (e.g. after rebind --takeover)
// is never placed in or kept in released. bindings: bindings.json merged with desired.bindings; agents: desired rows.
function released(prev, { bindings, agents, observed, detached = [] }) {
  const ids = new Set(agents.map((a) => a.id));
  const active = new Set(Object.entries(bindings).filter(([id]) => ids.has(id)).map(([, b]) => b.instance_id));
  const byId = new Map(observed.map((p) => [p.id, p]));
  const next = {};
  const keep = (instanceId, uid) => {
    if (active.has(instanceId)) return;
    const p = byId.get(instanceId);
    if (p?.kind && (p.uid ?? null) === uid) next[instanceId] = uid;
  };
  for (const [instanceId, uid] of Object.entries(prev)) keep(instanceId, uid);
  for (const [id, b] of Object.entries(bindings)) if (!ids.has(id)) keep(b.instance_id, byId.get(b.instance_id)?.uid ?? null);
  for (const instanceId of detached) keep(instanceId, byId.get(instanceId)?.uid ?? null);
  return next;
}

module.exports = { watch, unobserved, keepEnded, released, retiring, pruneRemoved, removedRoot, under, KEEP_REMOVED_MS, CONFIRM_MS };
