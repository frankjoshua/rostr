'use strict';
// Registering what herdr shows ([register] in node.toml) and retiring what was removed, closed by hand or ended: the
// report's agent_changes, from what herdr shows and the cached desired state. Pure; node/loop.js keeps the
// removed-worktree paths (removed-worktrees.json), the hand-closed panes (closed-panes.json), the ended programs
// (exited-agents.json) and logs. Items are recomputed every pass, so each one repeats until desired shows its result
// (the pane bound to an agent, reports_to set, the agent gone) and then is no longer produced.

const path = require('node:path');
const { cleanCwd } = require('../shared/clean');

const KEEP_REMOVED_MS = 7 * 24 * 3600_000;
const CONFIRM_MS = 3_000; // a watched end (pane missing, program ended) lasting this long, herdr answering throughout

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

// The bound panes this run of the client watches (spec §6.3): hand closes, and the ends of programs not relaunched.
// seen: Map agent_id → {pane_id, terminal_id, running} of bound panes this run observed (running: its agent ran there
// then); gone: Map agent_id → {pane_id, terminal_id, running, reason, at} of those that ended at an earlier
// observation; observed: herdr's panes now (a pane moved to another workspace gets a new pane id but keeps its
// terminal); exited: Set of pane ids herdr announced exited this run (pane.exited: the pane's process died); ends: Set
// of agent ids whose program ending retires them (relaunch_on_exit false).
// - A seen pane missing without an exit was closed by hand (reason pane_closed).
// - An agent of `ends` seen running whose pane now runs no agent (it quit, the pane stays) or is missing after an exit
//   (it died with its pane) ended (reason exited). Any other exit is forgotten: reconcile holds and relaunches it.
// Either is confirmed once it still holds CONFIRM_MS later: herdr answered both observations, so it was not shutting
// down (a stopping herdr refuses requests and a killed one closes the event socket, which ends the client). A restart
// or a client that was not watching starts with nothing seen, so neither can close or end anything.
// Returns {seen, gone, confirmed: [{agent_id, pane_id, reason}]}; the caller adds this pass's bound panes to seen.
function watchPanes({ seen, gone, observed, exited, ends = new Set(), ignored = new Set(), now, confirmMs = CONFIRM_MS }) {
  const panes = new Map();
  for (const p of observed) { panes.set(p.pane_id, p); if (p.terminal_id) panes.set(p.terminal_id, p); }
  const nextSeen = new Map(), nextGone = new Map(), confirmed = [];
  for (const [agentId, pane] of seen) {
    if (ignored.has(agentId)) continue;
    const p = panes.get(pane.pane_id) ?? (pane.terminal_id ? panes.get(pane.terminal_id) : undefined);
    const was = gone.get(agentId);
    const ending = pane.running && ends.has(agentId);
    let reason;
    if (p) {
      if (p.kind || !ending) { nextSeen.set(agentId, pane); continue; }
      reason = 'exited';
    } else if (exited.has(pane.pane_id) || was?.reason === 'exited') {
      if (!ending) continue;
      reason = 'exited';
    } else reason = 'pane_closed';
    const since = was?.pane_id === pane.pane_id && was.reason === reason ? was.at : now;
    if (now - since >= confirmMs) { confirmed.push({ agent_id: agentId, pane_id: pane.pane_id, reason }); continue; }
    nextGone.set(agentId, { ...pane, reason, at: since });
    nextSeen.set(agentId, pane);
  }
  return { seen: nextSeen, gone: nextGone, confirmed };
}

// A closed pane's or ended program's agent stays in closed-panes.json or exited-agents.json ({agent_id: {pane_id, at}})
// until `agents` (desired rows) no longer has it.
const keepDesired = (pending, agents) => Object.fromEntries(Object.entries(pending).filter(([id]) => agents.some((a) => a.id === id)));

// Panes let go: an agent that left desired while bound (retired through the API, moved to another computer)
// leaves its process running in its pane; that pane is not registered again while the same terminal still runs an
// agent (released-panes.json: {pane_id: terminal_id}). Once that agent exits, a new one started there registers.
// bindings: bindings.json, which still names the agent at the first pass after it left; agents: desired rows.
function releasedPanes(released, { bindings, agents, observed }) {
  const ids = new Set(agents.map((a) => a.id));
  const byPane = new Map(observed.map((p) => [p.pane_id, p]));
  const next = {};
  const keep = (paneId, terminal) => { const p = byPane.get(paneId); if (p?.kind && (p.terminal_id ?? null) === terminal) next[paneId] = terminal; };
  for (const [paneId, terminal] of Object.entries(released)) keep(paneId, terminal);
  for (const [id, b] of Object.entries(bindings)) if (!ids.has(id)) keep(b.pane_id, byPane.get(b.pane_id)?.terminal_id ?? null);
  return next;
}

// The agent a worktree's agent reports to. Label rule first: group 1 of register.label on the workspace label,
// matched case-insensitively against the names of `agents`. Else, with register.repo, the agent whose cwd is the
// repo's main checkout (the pane's repo_root). None or several → null.
function managerFor(pane, register, agents) {
  const m = register.label && typeof pane.workspace_label === 'string' ? register.label.exec(pane.workspace_label) : null;
  if (m?.[1]) {
    const want = m[1].toLowerCase();
    const found = agents.filter((a) => a.name.toLowerCase() === want);
    if (found.length === 1) return found[0];
  }
  const root = register.repo ? cleanCwd(pane.repo_root) : null;
  if (!root) return null;
  const found = agents.filter((a) => cleanCwd(a.cwd) === root);
  return found.length === 1 ? found[0] : null;
}

// A registered agent's name: the pane's herdr agent name, else its workspace label, else its folder's name.
const nameFor = (p) => p.agent_name || p.workspace_label || (p.cwd ? path.posix.basename(p.cwd) : '') || null;

// register: cfg.register ({space, profiles: {kind: profile}, label: RegExp or null, repo: boolean}) or null (off).
// agents: this node's runnable desired rows (not refused, not retiring) — managers come from these.
// all: every desired row of this node (retire candidates and link targets' own rows).
// observed: raw herdr panes with checkout_path and repo_root; matches: reconcile's {agent_id: pane_id};
// held: pane ids never registered: bound to agents left out of reconcile (refused, retiring), in a conflict, or
// released (releasedPanes);
// removed: removed worktrees; closed: closed-panes.json; exits: exited-agents.json.
// Returns {changes, missingProfiles: kinds seen in an untracked pane with no register.profiles entry}.
function agentChanges({ register, agents, all, observed, matches, held = new Set(), removed = {}, closed = {}, exits = {}, ignored = new Set() }) {
  const changes = [], missingProfiles = new Set();
  for (const [agent_id, checkout_path] of Object.entries(retiring(all, removed))) if (!ignored.has(agent_id)) changes.push({ op: 'retire', agent_id, checkout_path });
  const byId = new Map(all.map((a) => [a.id, a]));
  for (const [agent_id, c] of Object.entries(closed)) if (byId.has(agent_id) && !ignored.has(agent_id)) changes.push({ op: 'retire', agent_id, reason: 'pane_closed', pane_id: c.pane_id });
  for (const [agent_id, e] of Object.entries(exits)) if (byId.has(agent_id) && !ignored.has(agent_id)) changes.push({ op: 'retire', agent_id, reason: 'exited', pane_id: e.pane_id });
  if (!register) return { changes, missingProfiles };

  const agentOn = new Map(Object.entries(matches).map(([id, paneId]) => [paneId, id]));
  for (const p of observed) {
    if (held.has(p.pane_id) || (p.checkout_path && removedRoot(p.checkout_path, removed))) continue;
    const boundId = agentOn.get(p.pane_id);
    if (!boundId && !p.kind) continue;
    const manager = p.checkout_path ? managerFor(p, register, agents) : null; // only a worktree's agents report to someone
    if (boundId) {
      if (!ignored.has(boundId) && manager && boundId !== manager.id && byId.get(boundId)?.reports_to === null) changes.push({ op: 'link', agent_id: boundId, reports_to: manager.id });
      continue;
    }
    const profile = register.profiles[p.kind];
    if (!profile) { missingProfiles.add(p.kind); continue; }
    const name = nameFor(p);
    if (!p.cwd || !name) continue;
    changes.push({
      op: 'register', pane_id: p.pane_id, name, space: manager ? manager.space_slug : register.space, kind: p.kind, cwd: p.cwd, profile,
      workspace_label: p.workspace_label, session_id: p.session_id ?? null, reports_to: manager ? manager.id : null,
    });
  }
  return { changes, missingProfiles };
}

module.exports = { agentChanges, watchPanes, keepDesired, releasedPanes, retiring, pruneRemoved, managerFor, KEEP_REMOVED_MS, CONFIRM_MS };
