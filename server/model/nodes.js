'use strict';
const { uuidv7 } = require('../ids');
const { nodeState, agentStatus, CHANNEL_TYPE_RE, isConfig, isObject } = require('./agents');
const { fail, RostrError } = require('./errors');
const { requireName } = require('./access');
const { LINK_NAME_RE, MAX_LINKS, startsHttp } = require('../../shared/links');
const { cleanTokens } = require('../../shared/tokens');
const { cleanInference, inferenceIdentity } = require('../../shared/inference');

const MISSING_MS = 300_000;
const CHANNEL_GRACE_MS = 300_000;
const REFUSED_WINDOW_MS = 3600_000;
const STATUSES = new Set(['idle', 'working', 'blocked', 'done', 'exited', 'unknown']);
const UP = new Set(['idle', 'working', 'blocked', 'done', 'unknown']);
const RESULT_TYPES = new Set(['launched', 'resumed', 'launch_failed', 'launch_refused', 'renamed', 'relabeled', 'exited']);
const CONFIGURED_STATES = new Set(['attached', 'detached', 'failed']);
const parse = (s) => (s == null ? null : JSON.parse(s));
const list = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' && v ? v : null);
const MAX_LINK_CHARS = 2048;
// An instance's links as stored (JSON text, null for none): an object of at most 8 named http(s) URLs. A bad entry is
// dropped; more than 8 drops them all. Never fails the report.
function storedLinks(v) {
  if (!isObject(v) || Object.keys(v).length > MAX_LINKS) return null;
  const ok = Object.entries(v).filter(([name, url]) => LINK_NAME_RE.test(name) && startsHttp(url) && url.length <= MAX_LINK_CHARS && URL.canParse(url));
  return ok.length ? JSON.stringify(Object.fromEntries(ok)) : null;
}
// An instance's tokens as stored (JSON text, null for none): shared/tokens.js drops bad entries and keeps 16.
function storedTokens(v) {
  const ok = cleanTokens(v);
  return ok.length ? JSON.stringify(ok) : null;
}

function storedInference(value) {
  const clean = cleanInference(value);
  return clean === null ? null : JSON.stringify(clean);
}

// Spec §9 rule table. Pure: plain objects in, {status, issues} out.
// nodes: [{id, name, state, may_sleep, conflicts: [{agent_id}]}];
// agents: enabled, live [{id, name, node_id, status, missing_since, running_since}];
// refused: [{agent_id, node_id}] from the last hour;
// channels: configured [{agent_id, type, state, reason, changed_at}].
// A node that may sleep (node.toml may_sleep) and is not online is asleep: it is not stale or offline
// as an issue, and its agents are not missing or node_offline as one.
function healthRules({ nodes, agents, refused, channels = [] }, nowMs) {
  const issues = [];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const asleep = (n) => !!n.may_sleep && n.state !== 'online';
  const add = (level, reason, node, agent, extra = {}) => issues.push({ level, reason, node: node?.name ?? null, agent: agent?.name ?? null, agent_id: agent?.id ?? null, ...extra });
  for (const a of agents) {
    const node = nodeById.get(a.node_id);
    if (asleep(node)) continue;
    if (node.state === 'offline') add('critical', 'node_offline', node, a);
    else if (a.status === 'missing' && a.missing_since && nowMs - Date.parse(a.missing_since) > MISSING_MS) add('degraded', 'missing', node, a);
  }
  for (const n of nodes) {
    if (n.state === 'stale' && !asleep(n)) add('degraded', 'node_stale', n, null);
    for (const c of n.conflicts) add('degraded', 'conflict', n, agentById.get(c.agent_id) || { id: c.agent_id, name: null });
  }
  const seen = new Set();
  for (const r of refused) {
    if (seen.has(r.agent_id)) continue;
    seen.add(r.agent_id);
    add('degraded', 'launch_refused', nodeById.get(r.node_id), agentById.get(r.agent_id) || { id: r.agent_id, name: null });
  }
  // A running agent should be attached to each configured channel: failed counts at once, anything
  // else after 5 min since the later of the channel's last state change and the instance appearing.
  for (const c of channels) {
    const a = agentById.get(c.agent_id);
    if (!a || !UP.has(a.status) || c.state === 'attached') continue;
    const since = Math.max(Date.parse(c.changed_at) || 0, Date.parse(a.running_since) || 0);
    if (c.state === 'failed' || nowMs - since > CHANNEL_GRACE_MS) {
      add('degraded', 'channel_not_attached', nodeById.get(a.node_id), a, { channel_type: c.type, state: c.state, detail_reason: c.reason ?? null });
    }
  }
  const status = issues.some((i) => i.level === 'critical') ? 'critical' : issues.length ? 'degraded' : 'ok';
  return { status, issues: issues.map(({ level, ...i }) => i) };
}

function nodesModel(ctx) {
  const { db, now, clock, m } = ctx;
  const callerId = (caller) => caller.principal.id;
  const liveAgentsOn = (nodeId) => db.prepare('SELECT * FROM agents WHERE node_id = ? AND retired_at IS NULL ORDER BY id').all(nodeId);

  function createNode(caller, body = {}) {
    if (caller.principal.type !== 'person') fail('forbidden', 'only a person can enrol a node');
    if (!m.scopeAllows(caller, 'admin')) fail('forbidden', 'enrolling a node needs an unscoped or owner-scoped token');
    const name = requireName(body.name);
    if (body.ssh_target != null && typeof body.ssh_target !== 'string') fail('bad_request', 'ssh_target must be a string');
    return m.tx(() => {
      const p = m.insertPrincipal('node', name, callerId(caller));
      db.prepare('INSERT INTO nodes (id, name, owner_id, ssh_target) VALUES (?,?,?,?)').run(p.id, p.name, callerId(caller), body.ssh_target || null);
      const { token } = m.insertToken(p.id, null, callerId(caller));
      m.append({ type: 'node_enrolled', actor_id: callerId(caller), node_id: p.id, data: { name: p.name, owner_id: callerId(caller) } });
      return { id: p.id, token };
    });
  }

  function nodeConnected(nodeId, hello = {}) {
    const spaceIds = list(hello.accepted_spaces).map((slug) => m.spaceRow(String(slug))?.id).filter(Boolean);
    const versions = hello.versions && typeof hello.versions === 'object' ? hello.versions : {};
    m.tx(() => {
      db.prepare(`UPDATE nodes SET connected = 1, last_seen_at = ?, versions = ?, plugins = ?, profiles = ?, accepted_spaces = ?, may_sleep = ?,
        ssh_target = COALESCE(?, ssh_target) WHERE id = ?`).run(now(), JSON.stringify(versions), JSON.stringify(list(hello.plugins).map(String)),
        JSON.stringify(list(hello.profiles).map(String)), JSON.stringify(spaceIds), hello.may_sleep === true ? 1 : 0, str(hello.ssh_target), nodeId);
      m.append({ type: 'node_connected', actor_id: nodeId, node_id: nodeId, data: { versions, last_revision: hello.last_revision ?? null } });
    });
  }

  function nodeDisconnected(nodeId) {
    m.tx(() => {
      db.prepare('UPDATE nodes SET connected = 0 WHERE id = ?').run(nodeId);
      m.append({ type: 'node_disconnected', actor_id: nodeId, node_id: nodeId, data: {} });
    });
  }

  const touchNode = (nodeId) => db.prepare('UPDATE nodes SET last_seen_at = ? WHERE id = ?').run(now(), nodeId);
  // ponytail: after a restart no socket is open; nodes reconnect and say hello again.
  const resetConnections = () => db.prepare('UPDATE nodes SET connected = 0').run();

  // The full desired state for one node (never a diff). Revision counts retired agents too so a
  // retire raises it; it can drop when an agent moves away, so nodes never skip on revision.
  const desiredRevision = (nodeId) => db.prepare('SELECT COALESCE(MAX(revision), 0) r FROM agents WHERE node_id = ?').get(nodeId).r;
  function desiredFor(nodeId) {
    const rows = liveAgentsOn(nodeId);
    const ids = new Set(rows.map((r) => r.id));
    const bindings = {};
    for (const i of db.prepare('SELECT agent_id, pane_id FROM instances WHERE node_id = ? AND agent_id IS NOT NULL ORDER BY pane_id').all(nodeId)) {
      if (ids.has(i.agent_id) && !bindings[i.agent_id]) bindings[i.agent_id] = { pane_id: i.pane_id };
    }
    const revision = desiredRevision(nodeId);
    return { revision, agents: rows.map((r) => ({ ...m.desiredRow(r), channels: m.desiredChannels(r.id) })), bindings };
  }

  function applyReport(nodeId, report = {}) {
    const agents = new Map(liveAgentsOn(nodeId).map((a) => [a.id, a]));
    const own = (id) => (agents.has(id) ? id : null); // a node writes only its own agents
    const instances = list(report.instances).filter((i) => str(i?.pane_id)).map((i) => ({
      pane_id: i.pane_id, address: i.address && typeof i.address === 'object' ? i.address : {}, workspace_label: str(i.workspace_label),
      cwd: str(i.cwd), kind: str(i.kind), herdr_name: str(i.herdr_name), status: STATUSES.has(i.status) ? i.status : 'unknown',
      session_id: str(i.session_id), agent_id: own(i.agent_id), links: storedLinks(i.links), tokens: storedTokens(i.tokens),
      inference: own(i.agent_id) && str(i.session_id) && i.kind === agents.get(i.agent_id).kind
        ? storedInference(i.inference) : null,
    }));
    const conflicts = list(report.conflicts).filter((c) => own(c?.agent_id) && Array.isArray(c.pane_ids))
      .map((c) => ({ agent_id: c.agent_id, pane_ids: c.pane_ids.map(String) }));
    const usage = m.tx(() => {
      // Registers only from a report built on the node's current desired state (before this report's own writes):
      // one built before the node received an agent registered from an earlier report still shows its pane unbound.
      const current = Number.isInteger(report.revision) && report.revision >= desiredRevision(nodeId);
      const at = now();
      const event = (type, agentId, data) => m.append({ type, actor_id: nodeId, node_id: nodeId, agent_id: agentId,
        space_id: agentId ? agents.get(agentId).space_id : null, data });
      const previousConflicts = parse(m.nodeRow(nodeId).conflicts);
      db.prepare('UPDATE nodes SET last_seen_at = ?, conflicts = ? WHERE id = ?').run(at, JSON.stringify(conflicts), nodeId);
      recordConflicts(previousConflicts, conflicts, event);
      replaceInstances(nodeId, agents, instances, at, event);
      const channels = list(report.channels).filter(isObject);
      replaceObservedChannels(nodeId, agents, channels.filter((c) => c.source === 'observed'), at, event);
      applyConfiguredChannels(nodeId, agents, channels.filter((c) => c.source === 'configured'), at, event);
      recordSessions(agents, list(report.sessions), event);
      recordResults(nodeId, list(report.results), own, event);
      applyChannelChanges(nodeId, agents, list(report.channel_changes), at, event);
      applyAgentChanges(nodeId, list(report.agent_changes), current);
      return m.recordUsage(nodeId, agents, list(report.usage));
    });
    if (usage) m.publishUsage(usage); // after the commit, like events
  }

  // What a node registers and retires by itself (its [register] setting, worktree removals, panes closed by hand,
  // programs that ended): register an untracked agent the node saw, link an agent in a worktree to its manager,
  // retire agents whose worktree the node saw removed, whose pane it saw closed by hand, or whose program it saw end
  // (only an agent not relaunched on exit). Runs after replaceInstances, so this report's instances exist.
  // Idempotent: the node repeats an item until its desired state shows the result. Items that do not hold are
  // dropped silently. Each change's event names this node, so the hub pushes it the new desired state.
  function applyAgentChanges(nodeId, changes, current) {
    const node = m.nodeRow(nodeId);
    const actor = { principal: { id: nodeId } };
    const accepted = new Set(parse(node.accepted_spaces));
    const profiles = new Set(parse(node.profiles));
    const liveOwn = (id) => { const a = typeof id === 'string' ? m.agentRow(id) : null; return a && a.node_id === nodeId && !a.retired_at ? a : null; };
    for (const c of changes.filter(isObject)) {
      if (c.op === 'register') {
        if (!current) continue;
        try { registerAgent(nodeId, c, { actor, accepted, profiles, liveOwn }); } catch (e) { if (!(e instanceof RostrError)) throw e; } // a bad field drops the item
      } else if (c.op === 'link') {
        const agent = liveOwn(c.agent_id);
        const target = liveOwn(c.reports_to);
        if (!agent || !target || agent.reports_to != null || target.id === agent.id || m.reportsLoop(agent.principal_id, target.principal_id)) continue;
        m.setReportsTo(agent, target.principal_id, nodeId, { by: 'node', reason: 'worktree' });
      } else if (c.op === 'retire' && (c.reason === 'pane_closed' || c.reason === 'exited')) {
        const agent = liveOwn(c.agent_id);
        if (agent && str(c.pane_id) && (c.reason === 'pane_closed' || !agent.relaunch_on_exit)) m.retireRow(agent, nodeId, { by: 'node', reason: c.reason, pane_id: c.pane_id });
      } else if (c.op === 'retire') {
        const agent = liveOwn(c.agent_id);
        const path = typeof c.checkout_path === 'string' && c.checkout_path.startsWith('/') ? c.checkout_path.replace(/\/+$/, '') : '';
        if (!agent || !path || (agent.cwd !== path && !agent.cwd.startsWith(`${path}/`))) continue;
        m.retireRow(agent, nodeId, { by: 'node', reason: 'worktree_removed', checkout_path: c.checkout_path });
      }
    }
  }

  // An untracked agent becomes an agent like adoption, bound to its pane, and not relaunched when its program ends
  // (relaunch_on_exit false: the node retires it instead). With reports_to (a worktree's manager, a live agent of
  // this node) it goes to the manager's space (reason "worktree"); without, to `space` (reason "seen"). Either way
  // only into a space this node accepted where it already runs a live agent, which an operator placed there first.
  // Skipped when the pane is bound or a live agent on this node has the item's session (an agent that moved, not a
  // new one); several agents in one folder without sessions are each registered.
  function registerAgent(nodeId, c, { actor, accepted, profiles, liveOwn }) {
    const inst = typeof c.pane_id === 'string' ? db.prepare('SELECT * FROM instances WHERE node_id = ? AND pane_id = ?').get(nodeId, c.pane_id) : null;
    if (!inst || !inst.kind || inst.agent_id || c.kind !== inst.kind || !profiles.has(c.profile)) return;
    const cols = m.normalize({ space: c.space, node: nodeId, name: c.name, kind: c.kind, profile: c.profile, cwd: c.cwd,
      workspace_label: c.workspace_label ?? null, relaunch_on_exit: false });
    const manager = c.reports_to == null ? null : liveOwn(c.reports_to);
    if (c.reports_to != null && (!manager || manager.space_id !== cols.space_id)) return;
    if (!accepted.has(cols.space_id) || !db.prepare('SELECT 1 FROM agents WHERE node_id = ? AND space_id = ? AND retired_at IS NULL').get(nodeId, cols.space_id)) return;
    const session = str(c.session_id);
    if (session && db.prepare('SELECT 1 FROM agents WHERE node_id = ? AND session_id = ? AND retired_at IS NULL').get(nodeId, session)) return;
    const taken = new Set(db.prepare('SELECT name FROM agents WHERE space_id = ? AND retired_at IS NULL').all(cols.space_id).map((a) => a.name));
    let name = cols.name;
    for (let n = 2; taken.has(name); n += 1) name = `${cols.name}-${n}`;
    const why = { by: 'node', reason: manager ? 'worktree' : 'seen' };
    m.adoptInstance(actor, inst, { ...cols, name: requireName(name), session_id: session ?? inst.session_id, reports_to: manager?.principal_id ?? null }, why, why);
  }

  // spec §6.3: the node changes what should be only from a deliberate action it saw in herdr (a Buzz bridge
  // attached or detached by hand). Only its own agents, only channel types it has a plug-in for. Idempotent:
  // the node repeats a change until its desired state shows it.
  function applyChannelChanges(nodeId, agents, changes, at, event) {
    const plugins = new Set(parse(m.nodeRow(nodeId).plugins) || []);
    for (const c of changes) {
      const agent = agents.get(c?.agent_id);
      if (!agent) continue;
      if (c.op === 'add' && CHANNEL_TYPE_RE.test(c.type ?? '') && plugins.has(c.type) && isConfig(c.config)) {
        if (db.prepare("SELECT 1 FROM channels WHERE agent_id = ? AND type = ? AND source = 'configured'").get(agent.id, c.type)) continue;
        const id = uuidv7();
        db.prepare(`INSERT INTO channels (id, agent_id, type, config, source, state, ord, changed_at, created_by, created_at)
          VALUES (?,?,?,?,'configured','pending',0,?,?,?)`).run(id, agent.id, c.type, JSON.stringify(c.config), at, nodeId, at);
        event('channel_added', agent.id, { channel_id: id, type: c.type, config: c.config, ord: 0, by: 'hand' });
      } else if (c.op === 'remove' && typeof c.channel_id === 'string') {
        const ch = db.prepare("SELECT * FROM channels WHERE id = ? AND agent_id = ? AND source = 'configured'").get(c.channel_id, agent.id);
        if (!ch) continue;
        db.prepare('DELETE FROM channels WHERE id = ?').run(ch.id);
        event('channel_removed', agent.id, { channel_id: ch.id, type: ch.type, config: parse(ch.config), by: 'hand' });
      }
    }
  }

  // Each result carries the node's sequence number (spec §8.2). A node resends what it could not confirm,
  // so only results above the last recorded number become events; unnumbered results are dropped.
  function recordResults(nodeId, results, own, event) {
    const last = db.prepare('SELECT result_seq FROM report_cursors WHERE node_id = ?').get(nodeId)?.result_seq ?? 0;
    const fresh = results.filter((r) => Number.isSafeInteger(r?.seq) && r.seq > last).sort((a, b) => a.seq - b.seq);
    for (const r of fresh) {
      if (RESULT_TYPES.has(r.type) && (r.agent_id == null || own(r.agent_id))) event(r.type, r.agent_id ?? null, r.detail ?? {});
    }
    if (fresh.length) {
      db.prepare('INSERT INTO report_cursors (node_id, result_seq) VALUES (?, ?) ON CONFLICT (node_id) DO UPDATE SET result_seq = excluded.result_seq')
        .run(nodeId, fresh.at(-1).seq);
    }
  }

  // A conflict is logged when it first appears or its panes change, not on every pass.
  function recordConflicts(previous, current, event) {
    const before = new Map(previous.map((c) => [c.agent_id, JSON.stringify(c.pane_ids)]));
    for (const c of current) if (before.get(c.agent_id) !== JSON.stringify(c.pane_ids)) event('conflict', c.agent_id, c);
  }

  function replaceInstances(nodeId, agents, instances, at, event) {
    const old = db.prepare('SELECT * FROM instances WHERE node_id = ?').all(nodeId);
    const untrackedBefore = new Set(old.filter((i) => i.kind && !i.agent_id).map((i) => i.pane_id));
    const byAgent = (rows) => new Map(rows.filter((i) => i.agent_id).map((i) => [i.agent_id, i]));
    const oldByAgent = byAgent(old);
    const newByAgent = byAgent([...instances].reverse()); // first instance wins when two claim one agent
    db.prepare('DELETE FROM instances WHERE node_id = ?').run(nodeId);
    const insert = db.prepare(`INSERT INTO instances (node_id, pane_id, address, workspace_label, cwd, kind, herdr_name, status, session_id, agent_id, observed_at, links, tokens, inference)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const seen = new Set();
    for (const i of instances) {
      if (seen.has(i.pane_id)) continue;
      seen.add(i.pane_id);
      insert.run(nodeId, i.pane_id, JSON.stringify(i.address), i.workspace_label, i.cwd, i.kind, i.herdr_name, i.status, i.session_id, i.agent_id, at, i.links, i.tokens, i.inference);
      if (i.kind && !i.agent_id && !untrackedBefore.has(i.pane_id)) {
        event('untracked_seen', null, { pane_id: i.pane_id, kind: i.kind, herdr_name: i.herdr_name, cwd: i.cwd });
      }
    }
    for (const id of agents.keys()) {
      const before = oldByAgent.get(id);
      const after = newByAgent.get(id);
      const o = before ? before.status : 'missing';
      const n = after ? after.status : 'missing';
      if (o !== n) event('status_changed', id, { old: o, new: n, pane_id: (after || before).pane_id });
      // Links or tokens that change while the agent stays bound (a pane move, or the node restarted with other [links]
      // templates); gaining or losing a pane already shows as status_changed.
      if (before && after && before.links !== after.links) event('links_changed', id, { old: parse(before.links) ?? {}, new: parse(after.links) ?? {}, pane_id: after.pane_id });
      if (before && after && before.tokens !== after.tokens) event('tokens_changed', id, { old: parse(before.tokens) ?? [], new: parse(after.tokens) ?? [], pane_id: after.pane_id });
      if (before && after && inferenceIdentity(parse(before.inference)) !== inferenceIdentity(parse(after.inference))) {
        event('inference_changed', id, { old: parse(before.inference), new: parse(after.inference), pane_id: after.pane_id });
      }
    }
  }

  // Observed channels: one row per (agent, type) per node, kept across reports so changes are visible.
  // The server checks only the shape it stores (type id, config object); the plug-in that built it lives on the node.
  function replaceObservedChannels(nodeId, agents, reported, at, event) {
    const key = (agentId, type) => `${agentId}\u0000${type}`;
    const old = new Map(db.prepare("SELECT * FROM channels WHERE node_id = ? AND source = 'observed'").all(nodeId).map((c) => [key(c.agent_id, c.type), c]));
    const fresh = new Map();
    for (const c of reported) {
      // ponytail: a malformed channel is dropped, the rest of the report applies
      if (!agents.has(c.agent_id) || !CHANNEL_TYPE_RE.test(c.type ?? '') || !isConfig(c.config)) continue;
      fresh.set(key(c.agent_id, c.type), c);
    }
    for (const [k, c] of fresh) {
      const config = JSON.stringify(c.config);
      const detail = JSON.stringify(isObject(c.display) ? { display: c.display } : {});
      const prev = old.get(k);
      if (!prev) {
        const id = uuidv7();
        db.prepare(`INSERT INTO channels (id, agent_id, type, config, source, node_id, state, detail, ord, verified_at, changed_at, created_by, created_at)
          VALUES (?,?,?,?,'observed',?,'ok',?,100,?,?,?,?)`).run(id, c.agent_id, c.type, config, nodeId, detail, at, at, nodeId, at);
        event('address_changed', c.agent_id, { channel_id: id, type: c.type, old: null, new: c.config });
      } else if (prev.state === 'gone' || prev.config !== config) {
        db.prepare("UPDATE channels SET config = ?, state = 'ok', detail = ?, verified_at = ?, changed_at = ? WHERE id = ?").run(config, detail, at, at, prev.id);
        event('address_changed', c.agent_id, { channel_id: prev.id, type: c.type, old: prev.state === 'gone' ? null : parse(prev.config), new: c.config });
      } else {
        db.prepare('UPDATE channels SET detail = ?, verified_at = ? WHERE id = ?').run(detail, at, prev.id);
      }
    }
    for (const [k, prev] of old) {
      if (fresh.has(k) || prev.state === 'gone') continue;
      db.prepare("UPDATE channels SET state = 'gone' WHERE id = ?").run(prev.id);
      event('channel_gone', agents.has(prev.agent_id) ? prev.agent_id : null, { channel_id: prev.id, agent_id: prev.agent_id, type: prev.type, config: parse(prev.config) });
    }
  }

  // Configured channels change state only from the node that runs their agent (spec §4). Items for a
  // channel that is not a configured channel of a live agent on this node are ignored.
  function applyConfiguredChannels(nodeId, agents, reported, at, event) {
    const row = db.prepare("SELECT * FROM channels WHERE id = ? AND source = 'configured'");
    const update = db.prepare('UPDATE channels SET state = ?, detail = ?, node_id = ?, verified_at = ?, changed_at = ? WHERE id = ?');
    for (const item of reported) {
      const c = typeof item.channel_id === 'string' ? row.get(item.channel_id) : null;
      if (!c || !agents.has(c.agent_id) || !CONFIGURED_STATES.has(item.state)) continue;
      const given = isObject(item.detail) ? item.detail : {};
      const detail = {};
      if (isObject(given.display)) detail.display = given.display;
      if (typeof given.reason === 'string') detail.reason = given.reason;
      const changed = c.state !== item.state;
      update.run(item.state, JSON.stringify(detail), nodeId, at, changed ? at : c.changed_at, c.id);
      if (changed) event(`channel_${item.state}`, c.agent_id, { channel_id: c.id, type: c.type, from: c.state, to: item.state, reason: detail.reason ?? null });
    }
  }

  // The only agent column a node writes. A change bumps the revision so the node is pushed a
  // desired state that carries the new session id.
  function recordSessions(agents, sessions, event) {
    for (const s of sessions) {
      const agent = agents.get(s?.agent_id);
      const sessionId = str(s?.session_id);
      if (!agent || !sessionId || agent.session_id === sessionId) continue;
      db.prepare('UPDATE agents SET session_id = ?, revision = ? WHERE id = ?').run(sessionId, m.nextRevision(), agent.id);
      event('session_recorded', agent.id, { old: agent.session_id, new: sessionId });
      agent.session_id = sessionId;
    }
  }

  const nodeDetail = (caller, node) => node.owner_id === callerId(caller) || m.canDo(caller, 'see', { node: node.id });
  const nodeVisible = (caller, node) => nodeDetail(caller, node)
    || liveAgentsOn(node.id).some((a) => m.canDo(caller, 'see', m.agentTarget(a)));

  function nodeView(caller, node) {
    const out = {
      id: node.id, name: node.name, owner_id: node.owner_id, ssh_target: node.ssh_target, versions: parse(node.versions),
      plugins: parse(node.plugins), profiles: parse(node.profiles),
      accepted_spaces: parse(node.accepted_spaces).map((id) => m.spaceRow(id)?.slug).filter(Boolean), may_sleep: !!node.may_sleep,
      connected: !!node.connected, last_seen_at: node.last_seen_at, state: nodeState(node, clock()),
      agent_count: liveAgentsOn(node.id).filter((a) => m.canDo(caller, 'see', m.agentTarget(a))).length,
    };
    if (nodeDetail(caller, node)) {
      out.conflicts = parse(node.conflicts);
      out.untracked = db.prepare('SELECT pane_id, kind, herdr_name, cwd, workspace_label, status FROM instances WHERE node_id = ? AND agent_id IS NULL AND kind IS NOT NULL ORDER BY pane_id').all(node.id);
    }
    return out;
  }

  const listNodes = (caller) => ({ nodes: db.prepare('SELECT * FROM nodes ORDER BY name, id').all().filter((n) => nodeVisible(caller, n)).map((n) => nodeView(caller, n)) });

  function getNode(caller, id) {
    const node = m.nodeRow(id);
    if (!node || !nodeVisible(caller, node)) fail('not_found', `unknown node ${id}`);
    return { node: nodeView(caller, node) };
  }

  // Spec §8.1 contact: 404 unknown, 403 without contact, 409 {status} only when the agent has no
  // channel at all (of `type`, when asked). States never hide a channel; the caller reads `state`.
  function contact(caller, ref, type = null) {
    const row = m.resolveRef(caller, ref);
    if (!m.canDo(caller, 'contact', m.agentTarget(row))) fail('forbidden', 'contact on the agent required');
    const status = agentStatus(row, nodeState(m.nodeRow(row.node_id), clock()), m.boundInstance(row));
    const channels = m.channelEntries(row).filter((c) => !type || c.type === type);
    if (!channels.length) fail('no_channel', `agent has no ${type ? `${type} ` : ''}channel`, { status });
    return { agent: { id: row.id, name: row.name, space: m.spaceRow(row.space_id).slug }, status, channels };
  }

  function eventVisible(caller, e) {
    if (e.agent_id) { const a = m.agentRow(e.agent_id); return !!a && m.canDo(caller, 'see', m.agentTarget(a)); }
    if (e.space_id) return m.canDo(caller, 'see', { space: e.space_id });
    if (e.node_id) { const n = m.nodeRow(e.node_id); return !!n && nodeVisible(caller, n); }
    return e.actor_id === callerId(caller) || e.data?.principal_id === callerId(caller);
  }

  // `next` is the last seq scanned, so a client resumes with since=next even when a page was all hidden.
  function visibleEvents(caller, { since = 0, space = null, agent = null, limit = 500 } = {}) {
    const space_id = space ? m.spaceRow(space)?.id ?? fail('not_found', `unknown space ${space}`) : null;
    const agent_id = agent ? m.resolveRef(caller, agent).id : null;
    const page = m.eventsAfter(Number(since) || 0, { space_id, agent_id, limit: Math.min(Number(limit) || 500, 1000) });
    return { events: page.filter((e) => eventVisible(caller, e)), next: page.length ? page[page.length - 1].seq : Number(since) || 0 };
  }

  function health({ detail = true } = {}) {
    const nowMs = clock();
    const nodes = db.prepare('SELECT * FROM nodes').all().map((n) => ({ id: n.id, name: n.name, state: nodeState(n, nowMs), may_sleep: !!n.may_sleep, conflicts: parse(n.conflicts) }));
    const stateOf = new Map(nodes.map((n) => [n.id, n.state]));
    const missingSince = db.prepare(`SELECT MAX(at) at FROM events WHERE agent_id = ?
      AND type IN ('agent_created', 'adopted', 'agent_changed', 'status_changed')`);
    // When the agent's instance last appeared: its latest status change out of missing or exited.
    const runningSince = db.prepare(`SELECT MAX(at) at FROM events WHERE agent_id = ? AND type = 'status_changed'
      AND json_extract(data, '$.old') IN ('missing', 'exited')`);
    const agents = db.prepare('SELECT * FROM agents WHERE retired_at IS NULL AND enabled = 1 ORDER BY name, id').all().map((a) => ({
      id: a.id, name: a.name, node_id: a.node_id, status: agentStatus(a, stateOf.get(a.node_id), m.boundInstance(a)),
      missing_since: missingSince.get(a.id).at, running_since: runningSince.get(a.id).at,
    }));
    const refused = db.prepare("SELECT agent_id, node_id FROM events WHERE type = 'launch_refused' AND at >= ? AND agent_id IS NOT NULL ORDER BY seq")
      .all(new Date(nowMs - REFUSED_WINDOW_MS).toISOString());
    const channels = db.prepare(`SELECT c.agent_id, c.type, c.state, c.detail, c.changed_at FROM channels c JOIN agents a ON a.id = c.agent_id
      WHERE c.source = 'configured' AND a.retired_at IS NULL AND a.enabled = 1 ORDER BY a.name, a.id, c.ord, c.id`).all()
      .map(({ detail: d, ...c }) => ({ ...c, reason: parse(d).reason ?? null }));
    const out = healthRules({ nodes, agents, refused, channels }, nowMs);
    // Names and attach reasons (paths, identity names) stay private when detail is off.
    if (!detail) out.issues = out.issues.map(({ agent, detail_reason, ...i }) => i);
    return out;
  }

  // The figures behind GET /metrics (spec §9); app.js renders them as Prometheus text.
  function metrics() {
    const nowMs = clock();
    const nodes = db.prepare('SELECT * FROM nodes ORDER BY name, id').all();
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const agents = [];
    const channelCounts = new Map();
    for (const a of db.prepare('SELECT * FROM agents WHERE retired_at IS NULL ORDER BY name, id').all()) {
      const node = nodeById.get(a.node_id);
      const status = agentStatus(a, nodeState(node, nowMs), m.boundInstance(a));
      agents.push({ space: m.spaceRow(a.space_id).slug, agent_id: a.id, name: a.name, node: node.name, kind: a.kind, up: Boolean(a.enabled) && UP.has(status) });
      for (const c of m.channelEntries(a)) {
        const k = `${c.type}\u0000${c.state}`;
        channelCounts.set(k, (channelCounts.get(k) || 0) + 1);
      }
    }
    return {
      agents,
      nodes: nodes.map((n) => ({
        node: n.name, connected: Boolean(n.connected),
        last_seen_seconds: n.last_seen_at ? Math.floor((nowMs - Date.parse(n.last_seen_at)) / 1000) : -1,
        conflicts: parse(n.conflicts).length,
        untracked: db.prepare('SELECT COUNT(*) c FROM instances WHERE node_id = ? AND agent_id IS NULL AND kind IS NOT NULL').get(n.id).c,
      })),
      channels: [...channelCounts].sort().map(([k, count]) => { const [type, state] = k.split('\u0000'); return { type, state, count }; }),
      usage: m.usageMetrics(),
    };
  }

  // Called every 30 s by the server: logs node_stale / node_offline when a node's computed state
  // turns that way. The first sweep after start only records states.
  const lastStates = new Map();
  let seeded = false;
  function sweepNodes() {
    const nowMs = clock();
    const turned = [];
    for (const n of db.prepare('SELECT * FROM nodes').all()) {
      const state = nodeState(n, nowMs);
      const prev = lastStates.get(n.id);
      lastStates.set(n.id, state);
      if (seeded && prev && prev !== state && state !== 'online') turned.push({ id: n.id, state });
    }
    seeded = true;
    if (turned.length) {
      m.tx(() => { for (const t of turned) m.append({ type: `node_${t.state}`, actor_id: t.id, node_id: t.id, data: {} }); });
    }
  }

  return {
    createNode, nodeConnected, nodeDisconnected, touchNode, resetConnections, desiredFor, applyReport,
    listNodes, getNode, contact, eventVisible, visibleEvents, health, metrics, sweepNodes,
  };
}

module.exports = { nodesModel, healthRules };
