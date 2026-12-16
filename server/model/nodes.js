'use strict';
const { uuidv7 } = require('../ids');
const { nodeState, agentStatus, isChannelType, isConfig, isObject } = require('./agents');
const { fail, RostrError } = require('./errors');
const { requireName, subjectFor } = require('./access');
const { can } = require('../../shared/access');
const { isKind, isKindId } = require('../../shared/kinds');
const { LINK_NAME_RE, MAX_LINKS, startsHttp } = require('../../shared/links');
const { cleanTokens } = require('../../shared/tokens');
const { cleanInference, inferenceIdentity } = require('../../shared/inference');
const { cleanCwd, cleanSession, cleanName, cleanLabel } = require('../../shared/clean');
const { parseSleepAfter, sleepDelay, idleSince } = require('../../shared/sleep');

const MISSING_MS = 300_000;
const CHANNEL_GRACE_MS = 300_000;
const REFUSED_WINDOW_MS = 3600_000;
const STATUSES = new Set(['idle', 'working', 'blocked', 'done', 'exited', 'unknown', 'asleep']);
const LIVE = new Set(['idle', 'working', 'blocked', 'done']);
const UP = new Set([...LIVE, 'unknown']);
const RESULT_TYPES = new Set(['launched', 'resumed', 'launch_failed', 'launch_refused', 'renamed', 'relabeled', 'exited', 'expire_failed']);
const CONFIGURED_STATES = new Set(['attached', 'detached', 'failed']);
const NODE_WAKE_REASONS = new Set(['input', 'activity', 'policy_changed']);
// Events that carry a channel's settings, an address or an attach reason, and what is left of their data for a caller
// who may see the agent but not contact it: enough to know what changed and refetch (an address change with the
// channel's label, which everyone who sees the agent reads anyway).
const CHANNEL_EVENTS = new Set(['channel_added', 'channel_changed', 'channel_removed', 'channel_attached', 'channel_detached',
  'channel_failed', 'channel_gone', 'address_changed']);
const CHANNEL_EVENT_KEYS = ['channel_id', 'type', 'label', 'from', 'to', 'by'];
const MAX_NAME = 64;
const MAX_CWD = 4096;
const MAX_CHANNEL_LABEL = 128;
const MAX_VERSIONS = 16;
const MAX_VERSION_CHARS = 64;
const parse = (s) => (s == null ? null : JSON.parse(s));
const list = (v) => (Array.isArray(v) ? v : []);
const HOST_TYPE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RETIRE_REASON_RE = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_HOST_ID = 128;
const MAX_CAN = 16;
const MAX_CAN_CHARS = 32;
// A hello's list of words (what a host can be asked, what rostr reads there) as stored: the server keeps them for
// clients and gives a meaning to few, so it checks their shape only.
const words = (v) => list(v).filter((c) => typeof c === 'string' && c.length <= MAX_CAN_CHARS).slice(0, MAX_CAN);
// A node's host as stored (JSON text, null without a usable type): what the hello says of the system the node serves.
function storedHost(h) {
  if (!isObject(h) || typeof h.type !== 'string' || !HOST_TYPE_RE.test(h.type)) return null;
  return JSON.stringify({
    type: h.type, id: typeof h.id === 'string' && h.id.length <= MAX_HOST_ID ? h.id : null,
    can: words(h.can), describes: h.describes === 'host' ? 'host' : 'rostr', durable: h.durable === true, reads: words(h.reads),
  });
}
const str = (v) => (typeof v === 'string' && v ? v : null);
// A channel's label as stored: one short line without control characters, or none. Everyone who may see the agent
// reads it, so a plug-in puts nothing there that only those who may contact the agent should know.
const channelLabel = (v) => (typeof v === 'string' && v.trim() ? v.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, MAX_CHANNEL_LABEL) : null);

function sessionMtime(value, at) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return null;
  const timestamp = Date.parse(value);
  const iso = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
  // Ignore future values rather than repeatedly advancing activity on resends while waiting for the clock to catch up.
  return iso && iso <= at && iso.slice(0, 19) === value.slice(0, 19) ? iso : null;
}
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

// A node's versions as stored: at most 16 short strings under short names; the rest is dropped.
function storedVersions(v) {
  const short = (s) => typeof s === 'string' && s.length <= MAX_VERSION_CHARS;
  return isObject(v) ? Object.fromEntries(Object.entries(v).filter(([k, s]) => short(k) && short(s)).slice(0, MAX_VERSIONS)) : {};
}

// `name`, else the first free `name-2`, `name-3`…, with the name cut so each still fits in a name's 64 characters.
function freeName(name, taken) {
  let free = name;
  for (let n = 2; taken.has(free); n += 1) free = `${name.slice(0, MAX_NAME - `-${n}`.length)}-${n}`;
  return free;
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
    if (agentById.get(r.agent_id)?.status === 'asleep') continue;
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
  const markActivity = db.prepare('UPDATE agents SET sleep_activity_at = ? WHERE id = ?');
  const configuredBuzz = db.prepare("SELECT 1 FROM channels WHERE agent_id = ? AND source = 'configured' AND type = 'buzz'");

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

  // Offline masked every live agent's status. Start a new interval only on recovery, not on brief reconnects.
  function recover(node, at) {
    if (nodeState(node, Date.parse(at)) === 'offline') {
      db.prepare('UPDATE agents SET status_since = ? WHERE node_id = ? AND retired_at IS NULL').run(at, node.id);
    }
  }

  function nodeConnected(nodeId, hello = {}) {
    const spaceIds = list(hello.accepted_spaces).map((slug) => m.spaceRow(String(slug))?.id).filter(Boolean);
    const versions = storedVersions(hello.versions);
    m.tx(() => {
      const at = now();
      recover(m.nodeRow(nodeId), at);
      db.prepare(`UPDATE nodes SET connected = 1, reported = 0, last_seen_at = ?, versions = ?, host = ?, channel_types = ?, profiles = ?, accepted_spaces = ?, may_sleep = ?,
        ssh_target = COALESCE(?, ssh_target) WHERE id = ?`).run(at, JSON.stringify(versions), storedHost(hello.host), JSON.stringify(list(hello.channel_types).map(String)),
        JSON.stringify(list(hello.profiles).map(String)), JSON.stringify(spaceIds), hello.may_sleep === true ? 1 : 0, str(hello.ssh_target), nodeId);
      // A hello alone cannot confirm that an instance kept its foreground program across a reconnect.
      db.prepare("UPDATE channels SET verified_at = NULL WHERE node_id = ? AND source = 'observed'").run(nodeId);
      m.append({ type: 'node_connected', actor_id: nodeId, node_id: nodeId,
        data: { versions, last_revision: Number.isSafeInteger(hello.last_revision) ? hello.last_revision : null } });
    });
  }

  // A node that was connected (it said a hello this server took). A socket that closes without one, refused for its
  // protocol and redialling every second, was never connected and is not logged as leaving.
  function nodeDisconnected(nodeId) {
    m.tx(() => {
      if (!db.prepare('UPDATE nodes SET connected = 0 WHERE id = ? AND connected = 1').run(nodeId).changes) return;
      m.append({ type: 'node_disconnected', actor_id: nodeId, node_id: nodeId, data: {} });
    });
  }

  const touchNode = (nodeId) => m.tx(() => {
    const at = now();
    recover(m.nodeRow(nodeId), at);
    db.prepare('UPDATE nodes SET last_seen_at = ? WHERE id = ?').run(at, nodeId);
  });
  // ponytail: after a restart no socket is open; nodes reconnect and say hello again.
  const resetConnections = () => db.prepare('UPDATE nodes SET connected = 0').run();

  // Include the last move even when the highest-revision agent left this node.
  const desiredRevision = (nodeId) => db.prepare(`SELECT MAX(binding_revision,
    COALESCE((SELECT MAX(revision) FROM agents WHERE node_id = nodes.id), 0)) r FROM nodes WHERE id = ?`).get(nodeId).r;
  function desiredFor(nodeId) {
    const rows = liveAgentsOn(nodeId);
    const ids = new Set(rows.map((r) => r.id));
    const bindings = {}, released = {};
    for (const i of db.prepare('SELECT agent_id, id, uid, released FROM instances WHERE node_id = ? AND (agent_id IS NOT NULL OR released) ORDER BY id').all(nodeId)) {
      if (i.released) released[i.id] = i.uid;
      else if (ids.has(i.agent_id) && !bindings[i.agent_id]) {
        bindings[i.agent_id] = { instance_id: i.id, ...(str(i.uid) && { uid: i.uid }) };
      }
    }
    const revision = desiredRevision(nodeId);
    const spaceSleep = new Map(db.prepare('SELECT id, sleep_after FROM spaces').all().map((s) => [s.id, s.sleep_after]));
    return { revision, ...m.getSleepSettings(), bindings, ...(Object.keys(released).length && { released }), agents: rows.map((r) => ({
      ...m.desiredRow(r), sleep_after: r.sleep_after ?? spaceSleep.get(r.space_id) ?? null,
      sleep_uid: r.sleep_uid, last_active_at: r.sleep_activity_at,
      created_at: r.created_at, channels: m.desiredChannels(r.id),
    })) };
  }

  function applyReport(nodeId, report = {}) {
    // A delayed snapshot can overwrite a new binding, its session and channel, or retire it. Ask for a
    // fresh pass without acknowledging the outbox: the node will carry its unsent results and usage forward.
    const node = m.nodeRow(nodeId);
    if (node.binding_revision && (!Number.isSafeInteger(report.revision) || report.revision < node.binding_revision)) return null;
    const agents = new Map(liveAgentsOn(nodeId).map((a) => [a.id, a]));
    const own = (id) => (agents.has(id) ? id : null); // a node writes only its own agents
    const instances = list(report.instances).filter((i) => str(i?.id)).map((i) => ({
      id: i.id, uid: str(i.uid), workspace_label: str(i.workspace_label), profile: cleanName(i.profile),
      cwd: str(i.cwd), kind: str(i.kind), name: str(i.name), status: STATUSES.has(i.status) ? i.status : 'unknown',
      session_id: cleanSession(i.session_id), agent_id: own(i.agent_id), links: storedLinks(i.links), tokens: storedTokens(i.tokens),
      usage_session: own(i.agent_id) && i.kind === agents.get(i.agent_id).kind ? cleanSession(i.usage_session) : null,
      focused: i.focused, session_mtime: i.session_mtime,
      inference: own(i.agent_id) && cleanSession(i.session_id) && i.kind === agents.get(i.agent_id).kind
        ? storedInference(i.inference) : null,
    }));
    const conflicts = list(report.conflicts).filter((c) => own(c?.agent_id) && Array.isArray(c.instance_ids))
      .map((c) => ({ agent_id: c.agent_id, instance_ids: c.instance_ids.map(String) }));
    const { usage, activityChanged } = m.tx(() => {
      // Registers only from a report built on the node's current desired state (before this report's own writes):
      // one built before the node received an agent registered from an earlier report still shows its instance unbound.
      const revision = desiredRevision(nodeId);
      const current = report.revision === revision;
      const at = now();
      const event = (type, agentId, data) => m.append({ type, actor_id: nodeId, node_id: nodeId, agent_id: agentId,
        space_id: agentId ? agents.get(agentId).space_id : null, data });
      recover(node, at);
      db.prepare('UPDATE nodes SET last_seen_at = ?, reported = 1, conflicts = ? WHERE id = ?').run(at, JSON.stringify(conflicts), nodeId);
      recordConflicts(parse(node.conflicts), conflicts, event);
      const { previous, activityChanged } = replaceInstances(nodeId, agents, instances, conflicts, at, event);
      const channels = list(report.channels).filter(isObject);
      replaceObservedChannels(nodeId, agents, channels.filter((c) => c.source === 'observed'), at, event);
      applyConfiguredChannels(nodeId, agents, channels.filter((c) => c.source === 'configured'), at, event);
      recordSessions(agents, list(report.sessions), event);
      recordResults(nodeId, list(report.results), own, event);
      applyChannelChanges(nodeId, agents, list(report.channel_changes), at, event);
      applyAgentChanges(nodeId, list(report.agent_changes), current);
      applyWakeRequests(nodeId, agents, list(report.wake_requests));
      if (report.revision === revision) applySleepRequests(node, agents, list(report.sleep_requests), { instances, previous, conflicts, at, event });
      return { usage: m.recordUsage(nodeId, agents, list(report.usage)), activityChanged };
    });
    if (usage) m.publishUsage(usage); // after the commit, like events
    return activityChanged;
  }

  function applyWakeRequests(nodeId, agents, requests) {
    for (const request of requests) {
      if (!agents.has(request?.agent_id) || !NODE_WAKE_REASONS.has(request.reason)) continue;
      const row = m.agentRow(request.agent_id);
      if (!row.retired_at && row.asleep_at && row.asleep_at === request.asleep_at) m.wakeRow(row, nodeId, request.reason);
    }
  }

  function applySleepRequests(node, agents, requests, { instances, previous, conflicts, at, event }) {
    if (!requests.length || !node.connected) return;
    const global = m.getSleepSettings().sleep_after;
    if (global === null) return;
    const byId = new Map();
    const agentClaims = new Map(), uidClaims = new Map(), sessionClaims = new Map();
    const count = (counts, key) => { if (key) counts.set(key, (counts.get(key) || 0) + 1); };
    for (const inst of instances) {
      byId.set(inst.id, byId.has(inst.id) ? null : inst);
      count(agentClaims, inst.agent_id);
      count(uidClaims, inst.uid);
      count(sessionClaims, inst.session_id);
    }
    const desiredSessions = new Map();
    for (const row of agents.values()) count(desiredSessions, row.session_id);
    const conflicted = new Set(conflicts.map((c) => c.agent_id));
    const conflictInstances = new Set(conflicts.flatMap((c) => c.instance_ids));
    const accepted = new Set(parse(node.accepted_spaces));
    const spaceSleep = new Map(db.prepare('SELECT id, sleep_after FROM spaces').all().map((s) => [s.id, s.sleep_after]));
    const nowMs = Date.parse(at);
    for (const request of requests) {
      const known = agents.get(request?.agent_id);
      if (!known || request.revision !== known.revision || !str(request.instance_id) || !str(request.uid)) continue;
      // Reload after this report's writes: the validation must see the latest activity, session and retirement.
      const row = m.agentRow(request.agent_id);
      if (row.retired_at || row.asleep_at || row.kind !== 'omp' || !row.enabled || !row.resume || !row.session_id || !accepted.has(row.space_id)
        || (row.expires_at && Date.parse(row.expires_at) <= nowMs) || row.revision !== request.revision) continue;
      const delay = sleepDelay(global, row.sleep_after, spaceSleep.get(row.space_id) ?? null);
      if (!delay || delay !== request.sleep_after) continue;
      const since = idleSince({ last_active_at: row.sleep_activity_at, last_wake_at: row.last_wake_at, created_at: row.created_at });
      if (!(nowMs - Date.parse(since) >= parseSleepAfter(delay))) continue;

      // A report confirms an existing binding, not a claim on an arbitrary idle instance.
      const inst = byId.get(request.instance_id);
      const before = previous.get(row.id);
      if (!inst || inst.agent_id !== row.id || inst.kind !== row.kind || cleanCwd(inst.cwd) !== row.cwd || inst.session_id !== row.session_id
        || (inst.status !== 'idle' && inst.status !== 'done') || inst.focused !== false
        || inst.uid !== request.uid || before?.id !== inst.id
        || before.uid !== request.uid
        || conflicted.has(row.id) || conflictInstances.has(inst.id)
        || agentClaims.get(row.id) !== 1 || uidClaims.get(request.uid) !== 1) continue;
      if (sessionClaims.get(row.session_id) !== 1 || desiredSessions.get(row.session_id) !== 1 || configuredBuzz.get(row.id)) continue;

      const reason = `idle ${delay}`;
      db.prepare(`UPDATE agents SET asleep_at = ?, idle_since = ?, sleep_reason = ?, sleep_uid = ?, revision = ? WHERE id = ?`)
        .run(at, since, reason, request.uid, m.nextRevision(), row.id);
      event('slept', row.id, { reason });
    }
  }

  // What a node registers and retires by itself (its [register] setting, worktree removals, instances its owner ended,
  // programs that ended): register an untracked agent the node saw, link an agent in a worktree to its manager,
  // retire agents its owner ended (cause `owner`: a place closed by hand, a worktree removed, a thread settled) or
  // whose program it saw end (only an agent not relaunched on exit), and on a host that describes its agents have
  // an agent follow its instance. Runs after replaceInstances, so this report's instances exist.
  // Idempotent: the node repeats an item until its desired state shows the result. Items that do not hold are
  // dropped silently. Each change's event names this node, so the hub pushes it the new desired state.
  function applyAgentChanges(nodeId, changes, current) {
    const node = m.nodeRow(nodeId);
    const actor = { principal: { id: nodeId } };
    const accepted = new Set(parse(node.accepted_spaces));
    const profiles = new Set(parse(node.profiles));
    const host = parse(node.host);
    const liveOwn = (id) => { const a = typeof id === 'string' ? m.agentRow(id) : null; return a && a.node_id === nodeId && !a.retired_at ? a : null; };
    for (const c of changes.filter(isObject)) {
      if (c.op === 'register') {
        if (!current) continue;
        try { registerAgent(nodeId, c, { actor, accepted, profiles, liveOwn, host }); } catch (e) { if (!(e instanceof RostrError)) throw e; } // a bad field drops the item
      } else if (c.op === 'describe') {
        const agent = m.describesItself(host) ? liveOwn(c.agent_id) : null;
        const fields = agent && describedFields(c);
        if (fields) m.describeRow(agent, fields, nodeId);
      } else if (c.op === 'link') {
        const agent = liveOwn(c.agent_id);
        const target = liveOwn(c.reports_to);
        if (!agent || !target || agent.reports_to != null || target.id === agent.id || m.reportsLoop(agent.principal_id, target.principal_id)) continue;
        m.setReportsTo(agent, target.principal_id, nodeId, { by: 'node', reason: 'worktree' });
      } else if (c.op === 'retire') {
        const agent = liveOwn(c.agent_id);
        if (!agent || typeof c.reason !== 'string' || !RETIRE_REASON_RE.test(c.reason) || c.reason === 'expired') continue;
        if (c.cause !== 'owner' && !(c.cause === 'program' && !agent.relaunch_on_exit && !agent.asleep_at)) continue;
        if (host?.durable && agent.relaunch_on_exit && c.reason === 'settled') continue;
        const path = cleanCwd(c.path);
        m.retireRow(agent, nodeId, { by: 'node', cause: c.cause, reason: c.reason,
          ...(str(c.instance_id) && { instance_id: c.instance_id }), ...(path && { path }) });
      }
    }
  }

  // The fields of a describe item as an agent keeps them, cleaned as the node cleans them (shared/clean.js), so
  // what is stored is what the node compares next pass. A field that cannot be kept drops the item.
  function describedFields(c) {
    const out = {};
    if (c.name !== undefined) out.name = cleanName(c.name);
    if (c.kind !== undefined) out.kind = isKindId(c.kind) ? c.kind : null;
    if (c.cwd !== undefined) out.cwd = cleanCwd(c.cwd)?.length <= MAX_CWD ? cleanCwd(c.cwd) : null;
    if (c.profile !== undefined) out.profile = cleanName(c.profile);
    if (c.workspace_label !== undefined) out.workspace_label = cleanLabel(c.workspace_label);
    return Object.values(out).includes(null) ? null : out;
  }

  // An untracked agent becomes an agent like adoption, bound to its instance, and not relaunched when its program ends
  // (relaunch_on_exit false: the node retires it instead). With reports_to (the agent it works for, a live agent of
  // this node) it goes to that agent's space (reason "worktree"); without, to `space` (reason "seen"). Either way
  // only into a space this node accepted where a space operator consented: an agent an operator placed is live there
  // on this node, or the node itself holds operator on the space (a grant to its principal; a host whose every
  // agent can end by itself would otherwise stop registering once the last one did).
  // Skipped when the instance is bound or a live agent on this node has the item's session (an agent that moved, not a
  // new one); several agents in one folder without sessions are each registered. The name and label are what the host
  // showed (a folder name, a workspace label, a title), so ones longer than rostr's are cut: refused, the node would
  // resend the item on every pass. A host that launches needs a profile of this node and a kind rostr can resume;
  // on one that describes its agents the name is the instance's as it is (several may share it), elsewhere the
  // first free one in the space.
  // Restore: on a host that keeps a record (host.durable), an instance whose session is that of an agent of this
  // node the host itself ended (retired with cause `owner`) brings that agent back instead, with its id and history.
  // An agent a person retired, or one that expired, stays retired.
  function registerAgent(nodeId, c, { actor, accepted, profiles, liveOwn, host }) {
    const inst = typeof c.instance_id === 'string' ? db.prepare('SELECT * FROM instances WHERE node_id = ? AND id = ?').get(nodeId, c.instance_id) : null;
    if (!inst || !inst.kind || inst.agent_id || inst.released || c.kind !== inst.kind) return;
    if (m.launches(host) ? !profiles.has(c.profile) || !isKind(c.kind) : !cleanName(c.profile)) return;
    const session = cleanSession(c.session_id);
    if (session && db.prepare('SELECT 1 FROM agents WHERE node_id = ? AND session_id = ? AND retired_at IS NULL').get(nodeId, session)) return;
    if (session && host?.durable) {
      const ended = db.prepare(`SELECT * FROM agents WHERE node_id = ? AND session_id = ? AND retired_cause = 'owner' ORDER BY retired_at DESC, id DESC LIMIT 1`).get(nodeId, session);
      if (ended && accepted.has(ended.space_id)) { m.restoreRow(ended, inst, nodeId); return; }
    }
    const cols = m.normalize({ space: c.space, node: nodeId, name: cleanName(c.name),
      kind: c.kind, profile: cleanName(c.profile), cwd: c.cwd, workspace_label: m.observedLabel(c.workspace_label), relaunch_on_exit: false });
    const manager = c.reports_to == null ? null : liveOwn(c.reports_to);
    if (c.reports_to != null && (!manager || manager.space_id !== cols.space_id)) return;
    if (!accepted.has(cols.space_id)) return;
    if (!db.prepare('SELECT 1 FROM agents WHERE node_id = ? AND space_id = ? AND retired_at IS NULL').get(nodeId, cols.space_id)
      && !can(subjectFor(db, nodeId), 'manage', { space: cols.space_id }, now())) return;
    const taken = m.describesItself(host) ? new Set()
      : new Set(db.prepare('SELECT name FROM agents WHERE space_id = ? AND retired_at IS NULL').all(cols.space_id).map((a) => a.name));
    const why = { by: 'node', reason: manager ? 'worktree' : 'seen' };
    m.adoptInstance(actor, inst, { ...cols, name: freeName(cols.name, taken), session_id: session ?? inst.session_id, reports_to: manager?.principal_id ?? null }, why, why);
  }

  // spec §6.3: the node changes what should be only from a deliberate action it saw in its host (a Buzz bridge
  // attached or detached by hand). Only its own agents, only channel types it has a plug-in for. Idempotent:
  // the node repeats a change until its desired state shows it.
  function applyChannelChanges(nodeId, agents, changes, at, event) {
    const channelTypes = new Set(parse(m.nodeRow(nodeId).channel_types) || []);
    for (const c of changes) {
      const agent = agents.get(c?.agent_id);
      if (!agent || agent.asleep_at) continue;
      if (c.op === 'add' && isChannelType(c.type) && channelTypes.has(c.type) && isConfig(c.config)) {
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
      if (r.type === 'expired') {
        const agent = typeof r.agent_id === 'string' ? m.agentRow(r.agent_id) : null;
        const detail = r.detail;
        // Cleanup enforces the operator's exact scheduled intent, never a node-selected retirement.
        if (!agent || agent.node_id !== nodeId || agent.retired_at || agent.expires_at === null || !isConfig(detail)
          || detail.expires_at !== agent.expires_at || !(Date.parse(agent.expires_at) <= clock())
          || !(detail.instance_id === null || str(detail.instance_id))) continue;
        m.retireRow(agent, nodeId, { by: 'node', cause: 'deadline', reason: 'expired', expires_at: agent.expires_at, instance_id: detail.instance_id });
        continue;
      }
      // The detail goes into the log as the node sent it, so it is a small JSON object like a channel's config, or nothing.
      if (RESULT_TYPES.has(r.type) && (r.agent_id == null || own(r.agent_id))) event(r.type, r.agent_id ?? null, isConfig(r.detail) ? r.detail : {});
    }
    if (fresh.length) {
      db.prepare('INSERT INTO report_cursors (node_id, result_seq) VALUES (?, ?) ON CONFLICT (node_id) DO UPDATE SET result_seq = excluded.result_seq')
        .run(nodeId, fresh.at(-1).seq);
    }
  }

  // A conflict is logged when it first appears or its instances change, not on every pass.
  function recordConflicts(previous, current, event) {
    const before = new Map(previous.map((c) => [c.agent_id, JSON.stringify(c.instance_ids)]));
    for (const c of current) if (before.get(c.agent_id) !== JSON.stringify(c.instance_ids)) event('conflict', c.agent_id, c);
  }

  function replaceInstances(nodeId, agents, instances, conflicts, at, event) {
    const old = db.prepare('SELECT * FROM instances WHERE node_id = ?').all(nodeId);
    const untrackedBefore = new Set(old.filter((i) => i.kind && !i.agent_id).map((i) => i.id));
    const byAgent = (rows) => new Map(rows.filter((i) => i.agent_id).map((i) => [i.agent_id, i]));
    const oldByAgent = byAgent(old);
    const newByAgent = new Map();
    const ambiguous = new Set(conflicts.map((c) => c.agent_id));
    db.prepare('DELETE FROM instances WHERE node_id = ?').run(nodeId);
    const released = new Set(old.filter((i) => i.released).map((i) => i.uid ?? i.id));
    const insert = db.prepare(`INSERT INTO instances (node_id, id, uid, workspace_label, cwd, kind, name, profile, status, session_id, usage_session, agent_id, observed_at, links, tokens, inference, released)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const seen = new Set();
    for (const i of instances) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      if (i.agent_id) {
        if (newByAgent.has(i.agent_id)) ambiguous.add(i.agent_id);
        else newByAgent.set(i.agent_id, i);
      }
      const held = !i.agent_id && i.kind && released.has(i.uid ?? i.id);
      insert.run(nodeId, i.id, i.uid, i.workspace_label, i.cwd, i.kind, i.name, i.profile, i.status, i.session_id, i.usage_session, i.agent_id, at, i.links, i.tokens, i.inference, held ? 1 : 0);
      if (i.kind && !i.agent_id && !untrackedBefore.has(i.id)) {
        event('untracked_seen', null, { instance_id: i.id, kind: i.kind, name: i.name, cwd: i.cwd });
      }
    }
    let activityChanged = false;
    for (const [id, agent] of agents) {
      const before = oldByAgent.get(id);
      const after = newByAgent.get(id);
      const o = before ? before.status : 'missing';
      const n = after ? after.status : 'missing';
      let latest = agent.sleep_activity_at;
      if (o !== n) {
        const change = event('status_changed', id, { old: o, new: n, instance_id: (after || before).id });
        if (agentStatus(agent, 'online', before) !== agentStatus(agent, 'online', after)) m.markStatus(id, change.at);
        if (((LIVE.has(o) && LIVE.has(n)) || o === 'working' || n === 'working') && (!latest || at > latest)) {
          latest = at;
          activityChanged = true;
        }
      }
      if (after?.session_mtime && agent.kind === 'omp' && after.kind === agent.kind && LIVE.has(n)
        && after.session_id && after.session_id === agent.session_id && cleanCwd(after.cwd) === agent.cwd && !ambiguous.has(id)) {
        const mtime = sessionMtime(after.session_mtime, at);
        if (mtime && mtime >= agent.created_at && (!latest || mtime > latest)) latest = mtime;
      }
      // Journal writes can arrive on every pass. Persist them for sleep validation without requesting another pass.
      if (latest !== agent.sleep_activity_at) markActivity.run(latest, id);
      // Links or tokens that change while the agent stays bound (an instance that moved, or the node restarted with
      // other [links] templates); gaining or losing an instance already shows as status_changed.
      if (before && after && before.links !== after.links) event('links_changed', id, { old: parse(before.links) ?? {}, new: parse(after.links) ?? {}, instance_id: after.id });
      if (before && after && before.tokens !== after.tokens) event('tokens_changed', id, { old: parse(before.tokens) ?? [], new: parse(after.tokens) ?? [], instance_id: after.id });
      if (before && after && inferenceIdentity(parse(before.inference)) !== inferenceIdentity(parse(after.inference))) {
        event('inference_changed', id, { old: parse(before.inference), new: parse(after.inference), instance_id: after.id });
      }
    }
    return { previous: oldByAgent, activityChanged };
  }

  // Observed channels: one row per (agent, type) per node, kept across reports so changes are visible.
  // The server checks only the shape it stores (type id, config object); the plug-in that built it lives on the node.
  function replaceObservedChannels(nodeId, agents, reported, at, event) {
    const key = (agentId, type) => `${agentId}\u0000${type}`;
    const old = new Map(db.prepare("SELECT * FROM channels WHERE node_id = ? AND source = 'observed'").all(nodeId).map((c) => [key(c.agent_id, c.type), c]));
    const fresh = new Map();
    for (const c of reported) {
      // ponytail: a malformed channel is dropped, the rest of the report applies
      if (!agents.has(c.agent_id) || !isChannelType(c.type) || !isConfig(c.config)) continue;
      fresh.set(key(c.agent_id, c.type), c);
    }
    for (const [k, c] of fresh) {
      const config = JSON.stringify(c.config);
      const label = channelLabel(c.label);
      const detail = JSON.stringify({ ...(isObject(c.display) && { display: c.display }), ...(label && { label }) });
      const prev = old.get(k);
      if (!prev) {
        const id = uuidv7();
        db.prepare(`INSERT INTO channels (id, agent_id, type, config, source, node_id, state, detail, ord, verified_at, changed_at, created_by, created_at)
          VALUES (?,?,?,?,'observed',?,'ok',?,100,?,?,?,?)`).run(id, c.agent_id, c.type, config, nodeId, detail, at, at, nodeId, at);
        event('address_changed', c.agent_id, { channel_id: id, type: c.type, label, old: null, new: c.config });
      } else if (prev.state === 'gone' || prev.config !== config) {
        db.prepare("UPDATE channels SET config = ?, state = 'ok', detail = ?, verified_at = ?, changed_at = ? WHERE id = ?").run(config, detail, at, at, prev.id);
        event('address_changed', c.agent_id, { channel_id: prev.id, type: c.type, label, old: prev.state === 'gone' ? null : parse(prev.config), new: c.config });
      } else {
        db.prepare('UPDATE channels SET detail = ?, verified_at = ? WHERE id = ?').run(detail, at, prev.id);
      }
    }
    for (const [k, prev] of old) {
      if (fresh.has(k) || prev.state === 'gone') continue;
      db.prepare("UPDATE channels SET state = 'gone' WHERE id = ?").run(prev.id);
      // The agent may be retired or on another node by now. The event names it and its space all the same, so it
      // reaches the callers who may see that agent and not everyone who sees this node.
      m.append({ type: 'channel_gone', actor_id: nodeId, node_id: nodeId, agent_id: prev.agent_id, space_id: m.agentRow(prev.agent_id).space_id,
        data: { channel_id: prev.id, type: prev.type, config: parse(prev.config) } });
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
      if (channelLabel(given.label)) detail.label = channelLabel(given.label);
      if (typeof given.reason === 'string') detail.reason = given.reason;
      const changed = c.state !== item.state;
      update.run(item.state, JSON.stringify(detail), nodeId, at, changed ? at : c.changed_at, c.id);
      if (changed) event(`channel_${item.state}`, c.agent_id, { channel_id: c.id, type: c.type, label: detail.label ?? null, from: c.state, to: item.state, reason: detail.reason ?? null });
    }
  }

  // A change bumps the revision so the node gets the new session id.
  function recordSessions(agents, sessions, event) {
    for (const s of sessions) {
      const agent = agents.get(s?.agent_id);
      const sessionId = cleanSession(s?.session_id);
      if (!agent || !sessionId || agent.session_id === sessionId) continue;
      db.prepare('UPDATE agents SET session_id = ?, revision = ? WHERE id = ?').run(sessionId, m.nextRevision(), agent.id);
      event('session_recorded', agent.id, { old: agent.session_id, new: sessionId });
      agent.session_id = sessionId;
    }
  }

  const nodeDetail = (caller, node) => node.owner_id === callerId(caller) || m.canDo(caller, 'see', { node: node.id });
  const nodeVisible = (caller, node) => nodeDetail(caller, node)
    || liveAgentsOn(node.id).some((a) => m.canDo(caller, 'see', m.agentTarget(a)));

  // The ids of the spaces a caller may see, read on first use and kept for one listing.
  const spacesSeenBy = (caller) => { let ids; return () => (ids ??= new Set(m.listSpaces(caller).spaces.map((s) => s.id))); };

  // Someone who only sees an agent on the node is told the accepted spaces they may see, not the others' slugs.
  function nodeView(caller, node, seenSpaces) {
    const detail = nodeDetail(caller, node);
    const out = {
      id: node.id, name: node.name, owner_id: node.owner_id, ssh_target: node.ssh_target, versions: parse(node.versions),
      host: parse(node.host), channel_types: parse(node.channel_types), profiles: parse(node.profiles),
      accepted_spaces: parse(node.accepted_spaces).filter((id) => detail || seenSpaces().has(id)).map((id) => m.spaceRow(id)?.slug).filter(Boolean),
      may_sleep: !!node.may_sleep, connected: !!node.connected, last_seen_at: node.last_seen_at, state: nodeState(node, clock()),
      agent_count: liveAgentsOn(node.id).filter((a) => m.canDo(caller, 'see', m.agentTarget(a))).length,
    };
    if (detail) {
      out.conflicts = parse(node.conflicts);
      out.untracked = db.prepare('SELECT id instance_id, kind, name, cwd, workspace_label, profile, status FROM instances WHERE node_id = ? AND agent_id IS NULL AND kind IS NOT NULL ORDER BY id').all(node.id);
    }
    return out;
  }

  function listNodes(caller) {
    const seenSpaces = spacesSeenBy(caller);
    return { nodes: db.prepare('SELECT * FROM nodes ORDER BY name, id').all().filter((n) => nodeVisible(caller, n)).map((n) => nodeView(caller, n, seenSpaces)) };
  }

  function getNode(caller, id) {
    const node = m.nodeRow(id);
    if (!node || !nodeVisible(caller, node)) fail('not_found', `unknown node ${id}`);
    return { node: nodeView(caller, node, spacesSeenBy(caller)) };
  }

  // Spec §8.1 contact: 404 unknown, 403 without contact, 409 {status} only when the agent has no
  // channel at all (of `type`, when asked). States never hide a channel; the caller reads `state`.
  function contact(caller, ref, type = null) {
    const row = m.resolveRef(caller, ref);
    if (!m.canDo(caller, 'contact', m.agentTarget(row))) fail('forbidden', 'contact on the agent required');
    const nowMs = clock();
    const state = nodeState(m.nodeRow(row.node_id), nowMs);
    const instance = m.boundInstance(row);
    const status = agentStatus(row, state, instance);
    const channels = m.channelEntries(row, { state, instance, nowMs }).filter((c) => !type || c.type === type);
    if (!channels.length) fail('no_channel', `agent has no ${type ? `${type} ` : ''}channel`, { status });
    return { agent: { id: row.id, name: row.name, space: m.spaceRow(row.space_id).slug }, status, channels };
  }

  // grant_issued and grant_revoked go to callers who may list the grants on the object (admin on it, as GET /v1/grants)
  // and to the principal the grant names (who reads it in GET /v1/me). Seeing the object is not enough: a viewer
  // does not learn who holds which role.
  const grantNames = db.prepare("SELECT 1 FROM grants WHERE id = ? AND subject_type = 'principal' AND json_extract(subject, '$.principal') = ?");
  function grantEventVisible(caller, e) {
    const agent = e.agent_id ? m.agentRow(e.agent_id) : null;
    const admin = agent ? m.canDo(caller, 'admin', m.agentTarget(agent))
      : e.node_id ? m.isNodeOwner(caller, e.node_id) || m.canDo(caller, 'admin', { node: e.node_id })
      : !!e.space_id && m.canDo(caller, 'admin', { space: e.space_id });
    return admin || !!grantNames.get(e.data.id ?? e.data.grant_id, callerId(caller));
  }

  // The event as this caller may see it, or null. An event about an agent, a space or a node goes to those who may
  // see it; one about nothing of the kind to its actor and the principal it names. Narrower: grants (above),
  // untracked instances (the node's owner and holders of a grant on it, like the node's `untracked`), and channel
  // events, which everyone who sees the agent gets but only with their full data when they may contact it.
  function eventFor(caller, e) {
    if (e.type === 'sleep_after_changed') return e.space_id ? (m.canDo(caller, 'see', { space: e.space_id }) ? e : null) : e;
    if (e.type === 'grant_issued' || e.type === 'grant_revoked') return grantEventVisible(caller, e) ? e : null;
    // channel_gone rows written before the event named its agent carry the agent in data only
    const agentId = e.agent_id ?? (e.type === 'channel_gone' ? e.data.agent_id : null);
    if (agentId) {
      const a = m.agentRow(agentId);
      if (!a || !m.canDo(caller, 'see', m.agentTarget(a))) return null;
      if (!CHANNEL_EVENTS.has(e.type) || m.canDo(caller, 'contact', m.agentTarget(a))) return e;
      return { ...e, data: Object.fromEntries(CHANNEL_EVENT_KEYS.filter((k) => k in e.data).map((k) => [k, e.data[k]])) };
    }
    if (e.space_id) return m.canDo(caller, 'see', { space: e.space_id }) ? e : null;
    if (e.node_id) {
      const n = m.nodeRow(e.node_id);
      return n && (e.type === 'untracked_seen' ? nodeDetail(caller, n) : nodeVisible(caller, n)) ? e : null;
    }
    return e.actor_id === callerId(caller) || e.data?.principal_id === callerId(caller) ? e : null;
  }

  // A whole number from 1 to 1000; 500 when absent or not a number. SQLite reads a negative LIMIT as none.
  function pageLimit(v) {
    const n = v == null || v === '' ? NaN : Math.trunc(Number(v));
    return Number.isNaN(n) ? 500 : Math.min(Math.max(n, 1), 1000);
  }

  // Both cursors come from the scan, not the projection: even a wholly hidden page must advance.
  function visibleEvents(caller, { since = 0, before = null, space = null, agent = null, limit, order = before == null ? 'asc' : 'desc' } = {}) {
    if (order !== 'asc' && order !== 'desc') fail('bad_request', 'order must be asc or desc');
    const desc = order === 'desc';
    if (before != null && !desc) fail('bad_request', 'before requires descending order');
    const space_id = space ? m.spaceRow(space)?.id ?? fail('not_found', `unknown space ${space}`) : null;
    const agent_id = agent ? m.resolveRef(caller, agent).id : null;
    const from = eventSeq(since);
    const size = pageLimit(limit);
    const page = m.eventsAfter(from, { before: before == null ? null : eventSeq(before), space_id, agent_id, limit: desc ? size + 1 : size, desc });
    const more = page.length > size;
    if (more) page.pop();
    const newest = desc ? page[0] : page.at(-1);
    return { events: page.map((e) => eventFor(caller, e)).filter(Boolean), next: newest?.seq ?? from, prev: more ? page.at(-1).seq : null };
  }

  function health({ detail = true } = {}) {
    const nowMs = clock();
    const nodes = db.prepare('SELECT * FROM nodes').all().map((n) => ({ id: n.id, name: n.name, state: nodeState(n, nowMs), may_sleep: !!n.may_sleep, conflicts: parse(n.conflicts) }));
    const stateOf = new Map(nodes.map((n) => [n.id, n.state]));
    const channels = db.prepare(`SELECT c.agent_id, c.type, c.state, c.detail, c.changed_at FROM channels c JOIN agents a ON a.id = c.agent_id
      WHERE c.source = 'configured' AND a.retired_at IS NULL AND a.enabled = 1 ORDER BY a.name, a.id, c.ord, c.id`).all()
      .map(({ detail: d, ...c }) => ({ ...c, reason: parse(d).reason ?? null }));
    const waiting = new Set(channels.filter((c) => c.state !== 'attached').map((c) => c.agent_id));
    // This runs without a credential, so the log is read only where a rule needs it (a missing agent; a running
    // one with a channel not attached), newest event first, stopping at the first match.
    const missingSince = db.prepare(`SELECT at FROM events WHERE agent_id = ?
      AND type IN ('agent_created', 'adopted', 'agent_changed', 'agent_rebound', 'status_changed', 'woke') ORDER BY seq DESC LIMIT 1`);
    // When the agent's running instance last appeared.
    const runningSince = db.prepare(`SELECT at FROM events WHERE agent_id = ? AND type = 'status_changed'
      AND json_extract(data, '$.old') IN ('missing', 'exited', 'asleep') ORDER BY seq DESC LIMIT 1`);
    const agents = db.prepare('SELECT * FROM agents WHERE retired_at IS NULL AND enabled = 1 ORDER BY name, id').all().map((a) => {
      const status = agentStatus(a, stateOf.get(a.node_id), m.boundInstance(a));
      return { id: a.id, name: a.name, node_id: a.node_id, status,
        missing_since: status === 'missing' ? missingSince.get(a.id)?.at ?? null : null,
        running_since: UP.has(status) && waiting.has(a.id) ? runningSince.get(a.id)?.at ?? null : null };
    });
    const refused = db.prepare("SELECT agent_id, node_id FROM events WHERE type = 'launch_refused' AND at >= ? AND agent_id IS NOT NULL ORDER BY seq")
      .all(new Date(nowMs - REFUSED_WINDOW_MS).toISOString());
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

  function nodesForSpace(spaceId) {
    const ids = new Set(db.prepare('SELECT DISTINCT node_id FROM agents WHERE space_id = ? AND retired_at IS NULL').all(spaceId).map((r) => r.node_id));
    for (const n of db.prepare('SELECT id, accepted_spaces FROM nodes WHERE connected = 1').all()) {
      if (parse(n.accepted_spaces).includes(spaceId)) ids.add(n.id);
    }
    return [...ids];
  }

  return {
    createNode, nodeConnected, nodeDisconnected, touchNode, resetConnections, desiredFor, applyReport,
    listNodes, getNode, contact, eventFor, visibleEvents, health, metrics, sweepNodes, nodesForSpace,
  };
}

function eventSeq(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) fail('bad_request', 'expected a nonnegative event seq');
  return Number(value);
}

module.exports = { nodesModel, healthRules, eventSeq };
