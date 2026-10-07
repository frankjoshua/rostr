'use strict';
// Worktree workers ([workers] in node.toml): the report's agent_changes, from what herdr shows and the cached
// desired state. Pure; node/loop.js keeps the removed-worktree paths (removed-worktrees.json) and logs.
// Items are recomputed every pass, so each one repeats until desired shows its result (the pane bound to an
// agent, reports_to set, the agent gone) and then is no longer produced.

const KEEP_REMOVED_MS = 7 * 24 * 3600_000;

const under = (cwd, root) => typeof cwd === 'string' && (cwd === root || cwd.startsWith(`${root}/`));
const removedRoot = (cwd, removed) => Object.keys(removed).find((root) => under(cwd, root)) ?? null;

// removed = {checkout_path: seen_at ms}. Agents (desired rows) whose cwd is in a removed worktree: the server
// retires them on the next report; until then they are never launched. Returns {agent_id: checkout_path}.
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
    .filter(([root, at]) => now - at < KEEP_REMOVED_MS && agents.some((a) => under(a.cwd, root))));
}

// The agent a worktree's workspace label reports to: group 1 of the label pattern, matched case-insensitively
// against the names of `agents`; none or several → null.
function managerFor(label, workers, agents) {
  const m = typeof label === 'string' ? workers.label.exec(label) : null;
  if (!m?.[1]) return null;
  const want = m[1].toLowerCase();
  const found = agents.filter((a) => a.name.toLowerCase() === want);
  return found.length === 1 ? found[0] : null;
}

// workers: cfg.workers ({label: RegExp, profiles: {kind: profile}}) or null (off).
// agents: this node's runnable desired rows (not refused, not retiring) — managers come from these.
// all: every desired row of this node (retire candidates and link targets' own rows).
// observed: raw herdr panes with checkout_path; matches: reconcile's {agent_id: pane_id};
// held: pane ids bound to agents left out of reconcile (refused, retiring), never registered.
// Returns {changes, missingProfiles: kinds seen in a worker pane with no workers.profiles entry}.
function workerChanges({ workers, agents, all, observed, matches, held = new Set(), removed = {} }) {
  const changes = [], missingProfiles = new Set();
  for (const [agent_id, checkout_path] of Object.entries(retiring(all, removed))) changes.push({ op: 'retire', agent_id, checkout_path });
  if (!workers) return { changes, missingProfiles };

  const byId = new Map(all.map((a) => [a.id, a]));
  const agentOn = new Map(Object.entries(matches).map(([id, paneId]) => [paneId, id]));
  for (const p of observed) {
    if (!p.checkout_path || removedRoot(p.checkout_path, removed) || held.has(p.pane_id)) continue;
    const boundId = agentOn.get(p.pane_id);
    if (!boundId && !p.kind) continue;
    const manager = managerFor(p.workspace_label, workers, agents);
    if (!manager) continue;
    if (boundId) {
      if (boundId !== manager.id && byId.get(boundId)?.reports_to === null) changes.push({ op: 'link', agent_id: boundId, reports_to: manager.id });
      continue;
    }
    const profile = workers.profiles[p.kind];
    if (!profile) { missingProfiles.add(p.kind); continue; }
    if (!p.cwd) continue;
    changes.push({
      op: 'register', pane_id: p.pane_id, name: p.workspace_label, space: manager.space_slug, kind: p.kind, cwd: p.cwd, profile,
      workspace_label: p.workspace_label, session_id: p.session_id ?? null, reports_to: manager.id,
    });
  }
  return { changes, missingProfiles };
}

module.exports = { workerChanges, retiring, pruneRemoved, managerFor, KEEP_REMOVED_MS };
