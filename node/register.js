'use strict';
// What a node changes about what should be, by itself: the report's agent_changes, from what its host shows and
// the cached desired state. Registering what the host shows ([register] in node.toml), linking a worker to the
// agent it works for, retiring what ended (node/ends.js), and, on a host that describes its agents, having an
// agent follow its instance. Pure. Items are recomputed every pass, so each one repeats until desired shows its
// result (the instance bound to an agent, reports_to set, the agent gone or renamed) and then is no longer produced.

const path = require('node:path');
const { cleanCwd, cleanName, cleanLabel } = require('../shared/clean');
const { retiring, removedRoot, under } = require('./ends');

// The agent an instance's agent works for, from its host's hints (instance.owner), tried in this order: the agent
// bound to that instance, the one agent of that name (case-insensitive), the one agent in that folder. None or
// several → null. agents: this node's runnable desired rows; boundTo: Map instance id → agent id.
function ownerOf(hint, agents, boundTo) {
  if (!hint) return null;
  if (hint.instance) {
    const found = agents.find((a) => a.id === boundTo.get(hint.instance));
    if (found) return found;
  }
  if (hint.name) {
    const want = hint.name.toLowerCase();
    const found = agents.filter((a) => a.name.toLowerCase() === want);
    if (found.length === 1) return found[0];
  }
  const root = hint.cwd ? cleanCwd(hint.cwd) : null;
  if (!root) return null;
  const found = agents.filter((a) => cleanCwd(a.cwd) === root);
  return found.length === 1 ? found[0] : null;
}

// A registered agent's name: what the host calls the instance, else its workspace label, else its folder's name.
const nameFor = (p) => p.name || p.workspace_label || (p.cwd ? path.posix.basename(p.cwd) : '') || null;
// Its profile: the node's for the kind (what a host that launches starts it with), else what the host says it runs
// with, kept as rostr keeps names (the server stores it so).
const profileFor = (p, register) => cleanName(register?.profiles[p.kind] ?? p.profile);
// Its space when it works for no one: that of the longest register.paths prefix its folder is under, else register.space.
const spaceFor = (p, register) => (register.paths ?? []).find(([root]) => under(p.cwd, root))?.[1] ?? register.space;

// On a host that describes its agents (traits.describes 'host'): what a bound instance says differently from its
// agent's record, as the server stores it (shared/clean.js), or null. An agent is its instance there: a title
// written after the first turn, another provider, another worktree.
function described(p, agent, register) {
  const now = { name: cleanName(nameFor(p)), kind: p.kind, cwd: p.cwd, profile: profileFor(p, register), workspace_label: cleanLabel(p.workspace_label) };
  const diff = Object.entries(now).filter(([field, value]) => value != null && value !== agent[field]);
  return diff.length ? Object.fromEntries(diff) : null;
}

// register: cfg.register ({space, profiles: {kind: profile}, paths: [[folder, space]]}) or null (off).
// describes: the host's trait. agents: this node's runnable desired rows (not refused, not retiring) — managers come
// from these. all: every desired row of this node (retire candidates and link targets' own rows).
// observed: the host's instances (each with its `owner` hints); matches: reconcile's {agent_id: instance id};
// held: instance ids never registered: bound to agents left out of reconcile (refused, retiring), in a conflict, or
// let go (ends.js released); removed: removed paths; ended: ended.json; ignored: agents being expired.
// Returns {changes, missingProfiles: kinds seen in an untracked instance with no profile to register it with}.
function agentChanges({ register, describes = 'rostr', agents, all, observed, matches, held = new Set(), removed = {}, ended = {}, ignored = new Set() }) {
  const changes = [], missingProfiles = new Set();
  for (const [agent_id, root] of Object.entries(retiring(all, removed))) {
    if (!ignored.has(agent_id)) changes.push({ op: 'retire', agent_id, cause: 'owner', reason: removed[root].reason, path: root });
  }
  const byId = new Map(all.map((a) => [a.id, a]));
  for (const [agent_id, e] of Object.entries(ended)) {
    if (byId.has(agent_id) && !ignored.has(agent_id)) changes.push({ op: 'retire', agent_id, cause: e.cause, reason: e.reason, instance_id: e.instance_id });
  }
  if (!register && describes !== 'host') return { changes, missingProfiles };

  const boundTo = new Map(Object.entries(matches).map(([id, instanceId]) => [instanceId, id]));
  for (const p of observed) {
    if (held.has(p.id) || removedRoot(p.cwd, removed)) continue; // nothing under a removed path is registered: it would be retired next
    const boundId = boundTo.get(p.id);
    if (!boundId && !p.kind) continue;
    const manager = register ? ownerOf(p.owner, agents, boundTo) : null;
    if (boundId) {
      const agent = byId.get(boundId);
      if (!agent || ignored.has(boundId)) continue;
      if (describes === 'host') {
        const now = described(p, agent, register);
        if (now) changes.push({ op: 'describe', agent_id: boundId, ...now });
      }
      if (manager && boundId !== manager.id && agent.reports_to === null) changes.push({ op: 'link', agent_id: boundId, reports_to: manager.id });
      continue;
    }
    if (!register) continue;
    const profile = profileFor(p, register);
    if (!profile) { missingProfiles.add(p.kind); continue; }
    const name = nameFor(p);
    if (!p.cwd || !name) continue;
    changes.push({
      op: 'register', instance_id: p.id, name, space: manager ? manager.space_slug : spaceFor(p, register), kind: p.kind, cwd: p.cwd, profile,
      workspace_label: p.workspace_label, session_id: p.session_id ?? null, reports_to: manager ? manager.id : null,
    });
  }
  return { changes, missingProfiles };
}

module.exports = { agentChanges, ownerOf };
