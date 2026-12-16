'use strict';
const { isKind, isKindId } = require('../../shared/kinds');
const { can } = require('../../shared/access');
const { cleanCwd, cleanSession, cleanName, cleanLabel } = require('../../shared/clean');
const { parseSleepAfter } = require('../../shared/sleep');
const { uuidv7, UUID_RE } = require('../ids');
const { fail } = require('./errors');
const { requireName, subjectFor } = require('./access');

// Spec §4: the server checks a channel's type id and that config is a small JSON object, nothing more.
const CHANNEL_TYPE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_CONFIG_BYTES = 16384;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isChannelType = (v) => typeof v === 'string' && CHANNEL_TYPE_RE.test(v);
const isConfig = (v) => isObject(v) && Buffer.byteLength(JSON.stringify(v)) <= MAX_CONFIG_BYTES;
// What one agent record may carry, in line with a channel's config: every list and every agent_changed event repeats it.
const MAX_NOTES_BYTES = 16384;
const MAX_ARTIFACTS_BYTES = 65536;
const MAX_TAGS = 64;
const MAX_CWD = 4096;
const MAX_LABEL = 64;

const ONLINE_MS = 90_000;
const STALE_MS = 600_000;
const parse = (s) => (s == null ? null : JSON.parse(s));

// online: connected and a frame < 90 s ago · stale: otherwise, < 10 min · offline.
function nodeState(node, nowMs) {
  if (!node || !node.last_seen_at) return 'offline';
  const age = nowMs - Date.parse(node.last_seen_at);
  if (node.connected && age < ONLINE_MS) return 'online';
  return age < STALE_MS ? 'stale' : 'offline';
}

function agentStatus(row, state, instance) {
  if (row.retired_at) return 'retired';
  if (state === 'offline') return 'node_offline';
  if (row.asleep_at && (!instance || instance.status === 'asleep')) return 'asleep';
  if (instance && instance.status !== 'asleep') return instance.status;
  return row.enabled ? 'missing' : 'disabled';
}

function statusSince(row, node, status) {
  if (status === 'retired') return row.retired_at;
  const since = row.status_since ?? row.created_at;
  // Going offline is a clock threshold, not the time a sweep or a reader happens to notice it.
  if (status !== 'node_offline' || !node.last_seen_at) return since;
  const offline = new Date(Date.parse(node.last_seen_at) + STALE_MS).toISOString();
  return offline > since ? offline : since;
}

function currentSession(row, instance) {
  if (row.retired_at || instance?.status === 'exited') return null;
  if (row.asleep_at && (!instance || instance.status === 'asleep')) return row.session_id;
  if (instance?.kind !== row.kind) return null;
  return instance.session_id ?? instance.usage_session ?? row.session_id;
}

// What an agent's instance says of it on a host that describes its agents (a hello's host.describes 'host').
const DESCRIBED = ['name', 'kind', 'cwd', 'profile', 'workspace_label'];

// Fields the API accepts on create/PUT/PATCH; keys a client may echo back from GET are ignored.
const REQUIRED = ['space', 'name', 'kind', 'node', 'profile', 'cwd'];
const DEFAULTS = { workspace_label: null, expires_at: null, sleep_after: null, enabled: 1, resume: 1, relaunch_on_exit: 1, tags: '[]', artifacts: '[]', notes: '' };
const READ_ONLY = new Set(['id', 'space_slug', 'node_name', 'session_id', 'revision', 'principal_id',
  'created_at', 'retired_at', 'status', 'status_since', 'current_session', 'node_state', 'channels', 'links', 'tokens', 'inference', 'last_active_at',
  'asleep_at', 'idle_since', 'sleep_reason', 'last_wake_at']);
const ALIASES = { space_id: 'space', node_id: 'node' };

function agentsModel(ctx) {
  const { db, now, clock, m } = ctx;
  const callerId = (caller) => caller.principal.id;
  const agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id) || null;
  const visible = (caller, row) => m.canDo(caller, 'see', m.agentTarget(row));
  const nextRevision = () => db.prepare('SELECT COALESCE(MAX(revision), 0) + 1 r FROM agents').get().r;
  const setSince = db.prepare('UPDATE agents SET status_since = ? WHERE id = ?');
  const markStatus = (id, at) => setSince.run(at, id);
  const boundInstance = (row) => db.prepare('SELECT * FROM instances WHERE agent_id = ? AND node_id = ? ORDER BY observed_at DESC LIMIT 1')
    .get(row.id, row.node_id) || null;
  // A node's host as its last hello described it, and what follows from it. A node whose client never connected
  // has none yet and is taken for one that launches and is named by rostr, as every node was before hosts.
  const hostOf = (nodeId) => parse(m.nodeRow(nodeId).host);
  const launches = (host) => !host || host.can.includes('launch');
  const describesItself = (host) => host?.describes === 'host';
  // A host that launches starts the agent's program again, so its kind must be one rostr can resume. A host that
  // cannot is never given an agent to start (`placing`): its agents are adopted or registered from what it shows.
  function requireRunnable(cols, { placing }) {
    const host = hostOf(cols.node_id);
    if (launches(host)) { if (!isKind(cols.kind)) fail('invalid', `unknown kind ${cols.kind}`); return; }
    if (placing) fail('host_cannot_launch', `${m.nodeRow(cols.node_id).name} runs its agents in ${host.type}, where rostr starts none; adopt one it shows instead`);
  }

  // Fields common to public agent views, agent events and node desired state.
  function desiredRow(row) {
    return {
      id: row.id, space_id: row.space_id, space_slug: db.prepare('SELECT slug FROM spaces WHERE id = ?').get(row.space_id).slug,
      name: row.name, kind: row.kind, profile: row.profile, cwd: row.cwd,
      workspace_label: row.workspace_label, session_id: row.session_id, resume: !!row.resume,
      expires_at: row.expires_at,
      relaunch_on_exit: !!row.relaunch_on_exit, enabled: !!row.enabled, tags: parse(row.tags), revision: row.revision,
      reports_to: row.reports_to ?? null,
      sleep_after: row.sleep_after, asleep_at: row.asleep_at, idle_since: row.idle_since,
      sleep_reason: row.sleep_reason, last_wake_at: row.last_wake_at,
    };
  }

  // Configured channels as a node receives them in desired.agents[i].channels.
  const desiredChannels = (agentId) => db.prepare("SELECT id, type, config, ord FROM channels WHERE agent_id = ? AND source = 'configured' ORDER BY ord, id")
    .all(agentId).map((c) => ({ ...c, config: parse(c.config) }));

  // Address-book entries for one agent, ordered: ord, configured before observed, oldest first.
  // Observed channels count only from the agent's current node. Every state is listed:
  // the caller decides what a `gone` address or a `failed` attachment means to it.
  function channelEntries(row, { state, instance, nowMs } = {}) {
    const rows = db.prepare(`SELECT * FROM channels WHERE agent_id = ? AND (source = 'configured' OR node_id = ?)
      ORDER BY ord, CASE source WHEN 'configured' THEN 0 ELSE 1 END, created_at, id`).all(row.id, row.node_id);
    return rows.map((c) => {
      const detail = parse(c.detail);
      const entry = { id: c.id, type: c.type, source: c.source, label: detail.label ?? null, config: parse(c.config), display: detail.display ?? null, state: c.state };
      if (state && c.source === 'observed' && entry.display?.commands) {
        const commands = entry.display.commands;
        if ((Object.hasOwn(commands, 'send_text') || Object.hasOwn(commands, 'submit'))
          && (!row.asleep_at || instance?.status !== 'asleep' || row.retired_at || !row.enabled || !row.resume || !row.session_id
            || Date.parse(row.expires_at) <= nowMs || state !== 'online' || c.state !== 'ok' || !c.verified_at
            || c.verified_at !== instance.observed_at || nowMs - Date.parse(c.verified_at) >= ONLINE_MS)) {
          const { send_text, submit, ...safe } = commands;
          const { commands: _commands, ...description } = entry.display;
          // Keep normal agent commands and reads usable even when the address is only last known.
          entry.display = Object.keys(safe).some((key) => key !== 'remote_prefix') ? { ...description, commands: safe } : description;
        }
      }
      if (typeof detail.reason === 'string') entry.reason = detail.reason;
      if (c.source === 'observed') { const node = m.nodeRow(c.node_id); entry.node = { id: node.id, name: node.name }; }
      return Object.assign(entry, { verified_at: c.verified_at, changed_at: c.changed_at });
    });
  }

  // When each agent last started or stopped working: the time of its latest status_changed event to or from
  // `working` (null when none is left within event retention). One statement for any number of agents; per agent
  // it walks the events_agent index from the newest event and stops at the first match.
  const workedAt = db.prepare(`SELECT j.value agent_id, (SELECT at FROM events WHERE agent_id = j.value AND type = 'status_changed'
    AND 'working' IN (json_extract(data, '$.old'), json_extract(data, '$.new')) ORDER BY seq DESC LIMIT 1) at FROM json_each(?) j`);
  const lastWorked = (ids) => new Map(workedAt.all(JSON.stringify(ids)).map((r) => [r.agent_id, r.at]));

  // `worked`: lastWorked's time for this row; `at`: the response's time (one per list, so working agents tie).
  function view(caller, row, { detail = false, worked = lastWorked([row.id]).get(row.id), at = now() } = {}) {
    const nowMs = clock();
    const node = m.nodeRow(row.node_id);
    const state = nodeState(node, nowMs);
    const instance = boundInstance(row);
    const channels = detail && m.canDo(caller, 'contact', m.agentTarget(row))
      ? channelEntries(row, { state, instance, nowMs })
      : channelEntries(row).map(({ id, type, source, label, state: s }) => ({ id, type, source, label, state: s }));
    const status = agentStatus(row, state, instance);
    return {
      ...desiredRow(row), reports_to: reportsToView(caller, row.reports_to), node_id: row.node_id, node_name: node.name,
      notes: row.notes, principal_id: row.principal_id, created_at: row.created_at, retired_at: row.retired_at,
      status, status_since: statusSince(row, node, status), current_session: currentSession(row, instance),
      node_state: state, channels, links: parse(instance?.links) ?? {},
      tokens: parse(instance?.tokens) ?? [], last_active_at: status === 'working' ? at : worked,
      inference: instance?.session_id && instance.session_id === row.session_id && instance.kind === row.kind
        ? parse(instance.inference) : null,
      artifacts: parse(row.artifacts),
    };
  }

  // An agent target is named only to a caller who may see that agent.
  function reportsToView(caller, principalId) {
    if (!principalId) return null;
    const p = m.principalRow(principalId);
    if (p?.type === 'person') return { type: 'person', principal_id: p.id, name: p.name };
    const a = agentRow(principalId); // an agent's id is its principal's
    if (!a || !visible(caller, a)) return { hidden: true };
    return { type: 'agent', principal_id: a.principal_id, agent_id: a.id, name: a.name, space: m.spaceRow(a.space_id).slug, retired: !!a.retired_at };
  }

  // Whether following reports_to from `principalId` reaches `agentPrincipalId` (a loop if that agent pointed there).
  function reportsLoop(agentPrincipalId, principalId) {
    const seen = new Set();
    for (let p = principalId; p && !seen.has(p); p = agentRow(p)?.reports_to) {
      if (p === agentPrincipalId) return true;
      seen.add(p);
    }
    return false;
  }

  // The principal a write's `reports_to` ref names for `agent` ({principal_id, space_id}; no principal_id
  // yet on create). A person counts only with a grant on the agent's space, and an unknown or
  // ungranted person gets the same answer as an invisible agent, so ids cannot be probed.
  function reportsToTarget(caller, agent, ref) {
    if (ref === null) return null;
    const unknown = () => fail('not_found', `unknown agent or person ${ref}`);
    const person = UUID_RE.test(ref) ? m.principalRow(ref) : null;
    if (person?.type === 'person') {
      return can(subjectFor(db, person.id), 'see', { space: agent.space_id }, now()) ? person.id : unknown();
    }
    let target;
    try { target = resolveRef(caller, ref); } catch (e) { if (e.code === 'not_found') unknown(); throw e; }
    if (target.retired_at) fail('conflict', `${target.name} is retired`);
    if (target.principal_id === agent.principal_id) fail('bad_request', 'an agent cannot report to itself');
    if (agent.principal_id && reportsLoop(agent.principal_id, target.principal_id)) {
      fail('conflict', `loop: ${target.name} already reports to this agent, directly or through others`);
    }
    return target.principal_id;
  }

  // Inside tx(): one event per reports_to change; the caller has bumped the revision so the node gets it.
  const reportsToEvent = (row, old, actorId, data = {}) => m.append({ type: 'reports_to_changed', actor_id: actorId, space_id: row.space_id,
    node_id: row.node_id, agent_id: row.id, data: { old, new: row.reports_to ?? null, ...data } });

  function setReportsTo(row, principalId, actorId, data) {
    db.prepare('UPDATE agents SET reports_to = ?, revision = ? WHERE id = ?').run(principalId, nextRevision(), row.id);
    const updated = agentRow(row.id);
    reportsToEvent(updated, row.reports_to ?? null, actorId, data);
    return updated;
  }

  function listAgents(caller, q = {}) {
    // Retired rows only grow (every agent a node registered and saw end stays as one), so SQL leaves them out.
    const rows = db.prepare(`SELECT * FROM agents WHERE retired_at IS ${q.status === 'retired' ? 'NOT NULL' : 'NULL'} ORDER BY name, id`).all().filter((row) =>
      (!q.space || row.space_id === m.spaceRow(q.space)?.id)
      && (!q.node || row.node_id === q.node || m.nodeRow(row.node_id).name === q.node)
      && (!q.tag || parse(row.tags).includes(q.tag))
      && (!q.name || row.name === q.name)
      && visible(caller, row));
    const worked = lastWorked(rows.map((row) => row.id));
    const at = now();
    const agents = rows.map((row) => view(caller, row, { worked: worked.get(row.id), at }));
    return { agents: q.status ? agents.filter((a) => a.status === q.status) : agents };
  }

  // An id, or a name exactly one visible live agent has. Invisible agents are reported as unknown.
  function resolveRef(caller, ref) {
    if (UUID_RE.test(ref)) {
      const row = agentRow(ref);
      if (row && visible(caller, row)) return row;
      return fail('not_found', `unknown agent ${ref}`);
    }
    const rows = db.prepare('SELECT * FROM agents WHERE name = ? AND retired_at IS NULL ORDER BY id').all(ref).filter((r) => visible(caller, r));
    if (rows.length === 1) return rows[0];
    if (!rows.length) return fail('not_found', `unknown agent ${ref}`);
    return fail('ambiguous', `${rows.length} agents are named ${ref}; use an id`, {
      candidates: rows.map((r) => ({ id: r.id, name: r.name, space: m.spaceRow(r.space_id).slug, node: m.nodeRow(r.node_id).name })),
    });
  }

  const getAgent = (caller, ref) => ({ agent: view(caller, resolveRef(caller, ref), { detail: true }) });

  function normalize(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail('bad_request', 'body must be an object');
    const out = {};
    for (const [rawKey, v] of Object.entries(body)) {
      const key = ALIASES[rawKey] || rawKey;
      if (READ_ONLY.has(key)) continue;
      switch (key) {
        case 'space': {
          if (typeof v !== 'string') fail('bad_request', 'space must be an id or slug');
          const s = m.spaceRow(v); if (!s) fail('not_found', `unknown space ${v}`); out.space_id = s.id; break;
        }
        case 'node': {
          if (typeof v !== 'string') fail('bad_request', 'node must be an id');
          if (!m.nodeRow(v)) fail('not_found', `unknown node ${v}`); out.node_id = v; break;
        }
        case 'name': out.name = requireName(v); break;
        case 'kind': if (!isKindId(v)) fail('invalid', `unknown kind ${v}`); out.kind = v; break; // what the node can run: requireRunnable
        case 'profile':
          if (typeof v !== 'string' || !v || v.length > 64) fail('bad_request', 'profile must be 1..64 characters');
          out.profile = v; break;
        case 'sleep_after':
          if (v !== null && v !== 'never' && parseSleepAfter(v) === null) fail('bad_request', 'sleep_after must be a positive duration, never or null');
          out.sleep_after = v; break;
        case 'cwd': // stored in the one spelling the node compares with what its host reports
          out.cwd = cleanCwd(v);
          if (!out.cwd || out.cwd.length > MAX_CWD) fail('bad_request', `cwd must be an absolute path of at most ${MAX_CWD} characters`);
          break;
        case 'workspace_label':
          if (v !== null && (typeof v !== 'string' || !v || v.length > MAX_LABEL)) fail('bad_request', `workspace_label must be null or 1..${MAX_LABEL} characters`);
          out.workspace_label = v; break;
        case 'expires_at': {
          if (v === null) { out.expires_at = null; break; }
          const parts = typeof v === 'string' && /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)$/.exec(v);
          if (!parts) fail('bad_request', 'expires_at must be an ISO date-time or null');
          const [, year, month, day, hour, minute, second, zone] = parts;
          const y = Number(year);
          const days = +month === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28)
            : [4, 6, 9, 11].includes(+month) ? 30 : 31;
          if (+month < 1 || +month > 12 || +day < 1 || +day > days || +hour > 23 || +minute > 59 || +second > 59
            || (zone !== 'Z' && (+zone.slice(1, 3) > 23 || +zone.slice(4) > 59)) || !Number.isFinite(Date.parse(v))) {
            fail('bad_request', 'expires_at must be a valid ISO date-time');
          }
          out.expires_at = new Date(v).toISOString(); break;
        }
        case 'enabled': case 'resume': case 'relaunch_on_exit':
          if (typeof v !== 'boolean') fail('bad_request', `${key} must be true or false`);
          out[key] = v ? 1 : 0; break;
        case 'tags':
          if (!Array.isArray(v) || v.length > MAX_TAGS || !v.every((t) => typeof t === 'string' && t && t.length <= 64)) {
            fail('bad_request', `tags must be an array of at most ${MAX_TAGS} strings of 1..64 characters`);
          }
          out.tags = JSON.stringify([...new Set(v)]); break;
        case 'artifacts':
          if (!Array.isArray(v)) fail('bad_request', 'artifacts must be an array of {url, metadata} records');
          out.artifacts = JSON.stringify(v.map((artifact) => {
            if (!isObject(artifact) || Object.keys(artifact).some((k) => !['url', 'metadata'].includes(k))) {
              fail('bad_request', 'each artifact must be a {url, metadata} record');
            }
            const { url, metadata = {} } = artifact;
            if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\//.test(url) || !URL.canParse(url)) {
              fail('bad_request', 'artifact url must be an absolute http(s) URL of at most 2048 characters');
            }
            if (!isObject(metadata)) fail('bad_request', 'artifact metadata must be a JSON object');
            return { url, metadata };
          }));
          if (Buffer.byteLength(out.artifacts) > MAX_ARTIFACTS_BYTES) fail('bad_request', `artifacts must be at most ${MAX_ARTIFACTS_BYTES} bytes as JSON`);
          break;
        case 'notes':
          if (typeof v !== 'string' || Buffer.byteLength(v) > MAX_NOTES_BYTES) fail('bad_request', `notes must be a string of at most ${MAX_NOTES_BYTES} bytes`);
          out.notes = v; break;
        case 'reports_to': // a ref, resolved by reportsToTarget; the object GET returns is an echo and ignored
          if (v === null || typeof v === 'string') out.reports_to = v;
          else if (!isObject(v)) fail('bad_request', 'reports_to must be an agent ref, a person principal id or null');
          break;
        default: fail('bad_request', `unknown field ${rawKey}`);
      }
    }
    return out;
  }

  function requireAll(body) {
    const missing = REQUIRED.filter((k) => body[k] == null && body[`${k}_id`] == null);
    if (missing.length) fail('bad_request', `missing ${missing.join(', ')}`);
  }

  // Spec §5: operator on the space, and node owner or operator on the node.
  function requirePlacement(caller, spaceId, nodeId) {
    if (!m.canDo(caller, 'manage', { space: spaceId })) fail('forbidden', 'operator on the space required');
    if (!m.isNodeOwner(caller, nodeId, 'manage') && !m.canDo(caller, 'manage', { node: nodeId })) fail('forbidden', 'node owner or operator on the node required');
  }

  function insertAgent(caller, cols, eventType, eventData = {}, reportsToData = {}) {
    const p = m.insertPrincipal('agent', cols.name, callerId(caller));
    const row = { ...DEFAULTS, session_id: null, reports_to: null, ...cols, id: p.id, revision: nextRevision(), principal_id: p.id, created_at: now() };
    db.prepare(`INSERT INTO agents (id, space_id, name, kind, node_id, profile, cwd, workspace_label, session_id, resume,
      relaunch_on_exit, enabled, tags, artifacts, notes, revision, principal_id, created_at, reports_to, expires_at, sleep_after)
      VALUES (@id, @space_id, @name, @kind, @node_id, @profile, @cwd, @workspace_label, @session_id, @resume,
        @relaunch_on_exit, @enabled, @tags, @artifacts, @notes, @revision, @principal_id, @created_at, @reports_to, @expires_at, @sleep_after)`).run(row);
    const stored = agentRow(row.id);
    m.append({ type: eventType, actor_id: callerId(caller), space_id: row.space_id, node_id: row.node_id, agent_id: row.id, data: { ...eventData, agent: desiredRow(stored) } });
    if (stored.reports_to) reportsToEvent(stored, null, callerId(caller), reportsToData);
    return stored;
  }

  function createAgent(caller, body) {
    requireAll(body || {});
    const cols = normalize(body);
    requirePlacement(caller, cols.space_id, cols.node_id);
    requireRunnable(cols, { placing: true });
    if (cols.reports_to !== undefined) cols.reports_to = reportsToTarget(caller, { space_id: cols.space_id }, cols.reports_to);
    const row = m.tx(() => insertAgent(caller, cols, 'agent_created'));
    return { agent: view(caller, row, { detail: true }) };
  }

  // PATCH merges into the stored row; PUT (replace) resets every optional field to its default except
  // reports_to, which changes only when the body names it.
  function updateAgent(caller, ref, body, { replace = false } = {}) {
    const row = resolveRef(caller, ref);
    if (!m.canDo(caller, 'manage', m.agentTarget(row))) fail('forbidden', 'operator on the agent required');
    if (row.retired_at) fail('conflict', 'agent is retired');
    if (replace) requireAll(body || {});
    const cols = { ...(replace ? DEFAULTS : {}), ...normalize(body) };
    const next = { ...row, ...cols };
    if (cols.reports_to !== undefined) next.reports_to = reportsToTarget(caller, next, cols.reports_to);
    if (next.space_id !== row.space_id && !m.canDo(caller, 'manage', { space: next.space_id })) fail('forbidden', 'operator on the new space required');
    if (next.node_id !== row.node_id) requirePlacement(caller, next.space_id, next.node_id);
    if (next.node_id !== row.node_id || next.kind !== row.kind) requireRunnable(next, { placing: next.node_id !== row.node_id });
    if (describesItself(hostOf(row.node_id)) && next.node_id === row.node_id && DESCRIBED.some((k) => next[k] !== row[k])) {
      fail('conflict', `in ${hostOf(row.node_id).type} an agent's name, kind, folder, profile and workspace label are its instance's: change them there`);
    }
    if (row.asleep_at && (next.kind !== row.kind || next.node_id !== row.node_id || next.cwd !== row.cwd)) {
      fail('conflict', 'wake the agent before changing its kind, node or cwd');
    }
    if (row.asleep_at && row.resume && !next.resume) fail('conflict', 'wake the agent before disabling resume');
    const changes = {};
    for (const k of Object.keys(cols)) {
      if (next[k] !== row[k]) changes[k] = ['tags', 'artifacts'].includes(k) ? { old: parse(row[k]), new: parse(next[k]) } : { old: row[k], new: next[k] };
    }
    if (!Object.keys(changes).length) return { agent: view(caller, row, { detail: true }) };
    const { reports_to: reportsTo, ...fields } = changes;
    const updated = m.tx(() => {
      if (Object.keys(fields).length) {
        const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
        const revision = nextRevision();
        db.prepare(`UPDATE agents SET ${sets}, revision = @revision WHERE id = @id`).run({ ...next, revision });
        const event = m.append({ type: 'agent_changed', actor_id: callerId(caller), space_id: next.space_id, node_id: next.node_id, agent_id: row.id, data: { changes: fields } });
        if (fields.node_id || fields.enabled) {
          const statusOf = (a) => agentStatus(a, nodeState(m.nodeRow(a.node_id), clock()), boundInstance(a));
          if (statusOf(row) !== statusOf(next)) markStatus(row.id, event.at);
        }
        if (fields.node_id) {
          releaseBinding(row, next.node_id, revision, callerId(caller));
          // An instance id on a durable host is not a native session to resume on a launching host.
          if (hostOf(row.node_id)?.durable && launches(hostOf(next.node_id))) {
            db.prepare('UPDATE agents SET session_id = NULL WHERE id = ?').run(row.id);
          }
        }
      }
      if (reportsTo) setReportsTo(agentRow(row.id), reportsTo.new, callerId(caller));
      return agentRow(row.id);
    });
    return { agent: view(caller, updated, { detail: true }) };
  }

  function wakeAgent(caller, ref) {
    const row = manageable(caller, ref);
    if (row.retired_at) fail('conflict', 'agent is retired');
    const awake = row.asleep_at ? m.tx(() => wakeRow(row, callerId(caller), 'operator')) : row;
    return { agent: view(caller, awake, { detail: true }) };
  }

  function wakeRow(row, actorId, reason) {
    db.prepare(`UPDATE agents SET asleep_at = NULL, idle_since = NULL, sleep_reason = NULL, sleep_uid = NULL,
      last_wake_at = ?, revision = ? WHERE id = ?`).run(now(), nextRevision(), row.id);
    const event = m.append({ type: 'woke', actor_id: actorId, space_id: row.space_id, node_id: row.node_id, agent_id: row.id, data: { reason } });
    if (agentStatus(row, nodeState(m.nodeRow(row.node_id), clock()), boundInstance(row)) === 'asleep') markStatus(row.id, event.at);
    return agentRow(row.id);
  }

  function retireAgent(caller, ref) {
    const row = resolveRef(caller, ref);
    if (!m.canDo(caller, 'manage', m.agentTarget(row))) fail('forbidden', 'operator on the agent required');
    if (row.retired_at) fail('conflict', 'agent is already retired');
    return { agent: view(caller, m.tx(() => retireRow(row, callerId(caller))), { detail: true }) };
  }

  // Inside tx(): retire a live agent (API or node report).
  function retireRow(row, actorId, data = {}) {
    db.prepare(`UPDATE agents SET retired_at = ?, retired_cause = ?, revision = ?, asleep_at = NULL, idle_since = NULL, sleep_reason = NULL,
      sleep_uid = NULL WHERE id = ?`).run(now(), data.cause ?? null, nextRevision(), row.id);
    m.append({ type: 'agent_retired', actor_id: actorId, space_id: row.space_id, node_id: row.node_id, agent_id: row.id, data });
    return agentRow(row.id);
  }

  // A workspace label as the host reported it, as an agent's: a host may set no length limit, so a longer one is cut.
  const observedLabel = (label) => cleanLabel(label);

  // Inside tx(): what a node says its host shows of an agent the host describes (name, kind, folder, profile,
  // workspace label), stored as an agent's own change. `fields` are already checked; none differing changes nothing.
  function describeRow(row, fields, actorId) {
    const changes = Object.fromEntries(Object.entries(fields).filter(([k, v]) => v !== row[k]).map(([k, v]) => [k, { old: row[k], new: v }]));
    if (!Object.keys(changes).length) return row;
    const next = { ...row, ...fields, revision: nextRevision() };
    db.prepare(`UPDATE agents SET ${Object.keys(changes).map((k) => `${k} = @${k}`).join(', ')}, revision = @revision WHERE id = @id`).run(next);
    m.append({ type: 'agent_changed', actor_id: actorId, space_id: row.space_id, node_id: row.node_id, agent_id: row.id, data: { changes, by: 'node' } });
    return agentRow(row.id);
  }

  // An agent that is bound as it is made (adopted, registered, restored) gained its instance like one whose
  // instance turns up in a report, and the report that follows sees no change: its first status is written here,
  // so the log says since when it runs for everyone who reads that there (last_active_at, /health, clients).
  function appeared(agent, inst, actorId) {
    const event = m.append({ type: 'status_changed', actor_id: actorId, space_id: agent.space_id, node_id: agent.node_id,
      agent_id: agent.id, data: { old: 'missing', new: inst.status || 'unknown', instance_id: inst.id } });
    markStatus(agent.id, event.at);
    agent.status_since = event.at;
  }

  // Inside tx(): an agent its host ended, back under the same id because the host shows its instance again.
  function restoreRow(row, inst, actorId) {
    db.prepare('UPDATE agents SET retired_at = NULL, retired_cause = NULL, revision = ? WHERE id = ?').run(nextRevision(), row.id);
    db.prepare('UPDATE instances SET agent_id = ?, released = 0 WHERE node_id = ? AND id = ?').run(row.id, inst.node_id, inst.id);
    const restored = agentRow(row.id);
    m.append({ type: 'agent_restored', actor_id: actorId, space_id: row.space_id, node_id: row.node_id, agent_id: row.id,
      data: { instance_id: inst.id, by: 'node', agent: desiredRow(restored) } });
    appeared(restored, inst, actorId);
    return restored;
  }

  // Build a record from an untracked instance the node reported, and bind that instance to it. The name and the
  // profile default to what the host says of the instance (herdr says no profile: there the caller names one).
  function adoptAgent(caller, body = {}) {
    for (const k of ['node', 'instance_id', 'space']) if (body[k] == null) fail('bad_request', `missing ${k}`);
    if (typeof body.instance_id !== 'string') fail('bad_request', 'instance_id must be a string');
    // Placement first: a caller who may not place agents on this node learns nothing about its instances or their agents.
    const place = normalize({ space: body.space, node: body.node });
    requirePlacement(caller, place.space_id, place.node_id);
    const inst = db.prepare('SELECT * FROM instances WHERE node_id = ? AND id = ?').get(place.node_id, body.instance_id);
    if (!inst || !inst.kind) fail('not_found', `no observed agent in instance ${body.instance_id}`);
    if (inst.agent_id) fail('conflict', `instance ${body.instance_id} is already bound to ${inst.agent_id}`);
    if (!cleanCwd(inst.cwd)) fail('invalid', 'observed instance has no absolute cwd');
    const described = { name: body.name ?? cleanName(inst.name), profile: body.profile ?? inst.profile };
    for (const k of ['name', 'profile']) if (described[k] == null) fail('bad_request', `missing ${k}`);
    const cols = normalize({ ...described, kind: inst.kind, cwd: inst.cwd, workspace_label: observedLabel(inst.workspace_label),
      ...(Object.hasOwn(body, 'expires_at') ? { expires_at: body.expires_at } : {}) });
    requireRunnable({ ...place, ...cols }, { placing: false });
    const row = m.tx(() => adoptInstance(caller, inst, { ...place, ...cols, session_id: cleanSession(inst.session_id) }));
    return { agent: view(caller, row, { detail: true }) };
  }

  // Inside tx(): an agent from an observed, unbound instance (cols as normalize returns them, plus session_id),
  // bound to that instance. API adoption and a node's worktree registration both create agents this way.
  function adoptInstance(caller, inst, cols, eventData = {}, reportsToData = {}) {
    const agent = insertAgent(caller, cols, 'adopted', { instance_id: inst.id, ...eventData }, reportsToData);
    db.prepare('UPDATE instances SET agent_id = ?, released = 0 WHERE node_id = ? AND id = ?').run(agent.id, inst.node_id, inst.id);
    appeared(agent, inst, callerId(caller));
    return agent;
  }

  // A report from before the move must not undo it on either node. Keep the old instance visible for a
  // deliberate move back, not for registration as a new agent. Attachments describe the old binding only.
  function releaseBinding(row, targetNodeId, revision, actorId) {
    db.prepare('UPDATE nodes SET binding_revision = ? WHERE id IN (?, ?)').run(revision, row.node_id, targetNodeId);
    db.prepare('UPDATE instances SET agent_id = NULL, released = 1 WHERE agent_id = ?').run(row.id);
    const gone = db.prepare(`UPDATE channels SET state = 'gone', changed_at = ? WHERE agent_id = ?
      AND source = 'observed' AND state = 'ok' RETURNING id, node_id, type, config`).all(now(), row.id);
    for (const c of gone) {
      m.append({ type: 'channel_gone', actor_id: actorId, node_id: c.node_id, agent_id: row.id, space_id: row.space_id,
        data: { channel_id: c.id, type: c.type, config: parse(c.config) } });
    }
    db.prepare(`UPDATE channels SET state = 'pending', node_id = NULL, verified_at = NULL, detail = '{}', changed_at = ?
      WHERE agent_id = ? AND source = 'configured'`).run(now(), row.id);
    db.prepare('UPDATE agents SET sleep_activity_at = ? WHERE id = ?').run(now(), row.id);
  }

  // Rebind an existing live, awake agent to an observed instance on any node (launching or not), keeping its
  // identity, space, reports_to, tags, notes, artifacts, grants and history. With takeover: true, retire a
  // different live agent already bound to that instance and carry over its live observed channels on that node.
  function rebindAgent(caller, ref, body = {}) {
    const row = manageable(caller, ref);
    if (row.retired_at) fail('conflict', 'agent is retired');
    if (row.asleep_at) fail('conflict', 'wake the agent before rebinding it');
    if (!isObject(body)) fail('bad_request', 'body must be an object');
    const allowed = ['node', 'instance_id', 'profile', 'name', 'takeover', 'takeover_registered', 'expect_cwd', 'relaunch_on_exit'];
    for (const k of Object.keys(body)) if (!allowed.includes(k)) fail('bad_request', `unknown field ${k}`);
    for (const k of ['node', 'instance_id']) if (body[k] == null) fail('bad_request', `missing ${k}`);
    if (typeof body.instance_id !== 'string' || !body.instance_id) fail('bad_request', 'instance_id must be a string');
    for (const k of ['takeover', 'takeover_registered', 'relaunch_on_exit']) {
      if (body[k] !== undefined && typeof body[k] !== 'boolean') fail('bad_request', `${k} must be true or false`);
    }
    if (body.takeover && body.takeover_registered) fail('bad_request', 'choose one takeover mode');
    const expected = body.expect_cwd === undefined ? null : normalize({ cwd: body.expect_cwd }).cwd;
    if (body.name !== undefined) requireName(body.name);
    if (body.profile !== undefined) normalize({ profile: body.profile });
    const { node_id: targetNodeId } = normalize({ node: body.node });
    // Placement before inspecting instances: a caller who may not place agents here learns nothing about them.
    requirePlacement(caller, row.space_id, targetNodeId);
    const inst = db.prepare('SELECT * FROM instances WHERE node_id = ? AND id = ?').get(targetNodeId, body.instance_id);
    if (!inst || !inst.kind) fail('not_found', `no observed agent in instance ${body.instance_id}`);
    if (!cleanCwd(inst.cwd)) fail('invalid', 'observed instance has no absolute cwd');
    const target = m.nodeRow(targetNodeId);
    const targetHost = parse(target.host);
    const targetProfiles = parse(target.profiles);
    const nowMs = clock();
    const fresh = target.reported && nodeState(target, nowMs) === 'online' && nowMs - Date.parse(inst.observed_at) < ONLINE_MS;
    const guarded = expected || body.takeover_registered;
    if (guarded) {
      if (!fresh || inst.status === 'exited' || inst.status === 'asleep') fail('conflict', 'target instance is not live and recently observed');
      if (expected && cleanCwd(inst.cwd) !== expected) fail('conflict', 'target instance is in a different folder');
      if (!parse(target.accepted_spaces).includes(row.space_id)) fail('conflict', 'target node does not accept this space');
    }
    if (parse(target.conflicts).some((c) => c.instance_ids.includes(inst.id))) fail('conflict', 'target instance is in a conflict');
    if (inst.agent_id === row.id && row.node_id === targetNodeId) {
      if (body.relaunch_on_exit !== undefined && body.relaunch_on_exit !== !!row.relaunch_on_exit) {
        return updateAgent(caller, row.id, { relaunch_on_exit: body.relaunch_on_exit });
      }
      return { agent: view(caller, row, { detail: true }) };
    }
    const bound = inst.agent_id && inst.agent_id !== row.id ? agentRow(inst.agent_id) : null;
    const other = bound && !bound.retired_at && bound.node_id === targetNodeId ? bound : null;
    if (other) {
      if (!body.takeover && !body.takeover_registered) fail('conflict', `instance ${body.instance_id} is already bound to ${other.id}`);
      if (!m.canDo(caller, 'manage', m.agentTarget(other))) fail('forbidden', 'operator on the bound agent required');
      if (other.asleep_at) fail('conflict', 'wake the bound agent before taking over its instance');
      if (db.prepare('SELECT 1 FROM instances WHERE node_id = ? AND agent_id = ? AND id <> ?').get(targetNodeId, other.id, inst.id)) {
        fail('conflict', 'the bound agent has multiple instances');
      }
      if (body.takeover_registered) {
        // A person can turn off relaunch for any agent. Only the node's adoption of *this* instance is proof.
        const registered = db.prepare(`SELECT 1 FROM events WHERE agent_id = ? AND type = 'adopted' AND actor_id = ?
          AND json_extract(data, '$.by') = 'node' AND json_extract(data, '$.instance_id') = ?`).get(other.id, targetNodeId, inst.id);
        if (!registered || other.relaunch_on_exit || other.space_id !== row.space_id) {
          fail('conflict', 'target is not a temporary auto-registration in this space');
        }
      }
    }
    // A report sent before an adoption can temporarily show its instance unbound. An existing
    // session on the node is not a free target, even if the next binding has not arrived yet.
    if (inst.session_id && db.prepare(`SELECT 1 FROM agents WHERE node_id = ? AND retired_at IS NULL
      AND session_id = ? AND id NOT IN (?, ?)`).get(targetNodeId, inst.session_id, row.id, other?.id ?? row.id)) {
      fail('conflict', 'target session is already assigned to another agent');
    }
    const instProfile = cleanName(inst.profile);
    const fallbackProfile = !targetProfiles.length || targetProfiles.includes(row.profile) ? row.profile : null;
    const profile = describesItself(targetHost) ? (instProfile ?? body.profile ?? fallbackProfile) : (body.profile ?? instProfile ?? fallbackProfile);
    if (profile == null) fail('bad_request', 'missing profile');
    if (guarded && launches(targetHost) && !targetProfiles.includes(profile)) fail('conflict', 'target node lacks this profile');
    const name = describesItself(targetHost) ? (cleanName(inst.name) ?? body.name ?? row.name) : (body.name ?? row.name);
    const cols = normalize({ name, kind: inst.kind, profile, cwd: inst.cwd, workspace_label: observedLabel(inst.workspace_label) });
    requireRunnable({ node_id: targetNodeId, ...cols }, { placing: false });
    const sessionId = cleanSession(inst.session_id);
    const updated = m.tx(() => {
      const oldInst = boundInstance(row);
      const oldStatus = agentStatus(row, nodeState(m.nodeRow(row.node_id), clock()), oldInst);
      if (other) {
        retireRow(other, callerId(caller), { cause: 'rebound', reason: 'taken_over', into: row.id });
      }
      const revision = nextRevision();
      releaseBinding(row, targetNodeId, revision, callerId(caller));
      db.prepare('UPDATE instances SET agent_id = ?, released = 0 WHERE node_id = ? AND id = ?').run(row.id, targetNodeId, inst.id);
      if (other && fresh) {
        const liveObserved = db.prepare(`SELECT id, type FROM channels WHERE agent_id = ? AND node_id = ?
          AND source = 'observed' AND state = 'ok' AND verified_at = ?`).all(other.id, targetNodeId, inst.observed_at);
        for (const ch of liveObserved) {
          db.prepare("DELETE FROM channels WHERE agent_id = ? AND node_id = ? AND source = 'observed' AND type = ?").run(row.id, targetNodeId, ch.type);
          db.prepare('UPDATE channels SET agent_id = ? WHERE id = ?').run(row.id, ch.id);
        }
      }
      db.prepare(`UPDATE agents SET node_id = @node_id, kind = @kind, profile = @profile, cwd = @cwd,
        workspace_label = @workspace_label, name = @name, session_id = @session_id, relaunch_on_exit = @relaunch,
        revision = @revision WHERE id = @id`)
        .run({ ...cols, node_id: targetNodeId, session_id: sessionId, relaunch: Number(body.relaunch_on_exit ?? row.relaunch_on_exit), revision, id: row.id });
      const next = agentRow(row.id);
      const event = m.append({
        type: 'agent_rebound', actor_id: callerId(caller), space_id: next.space_id, node_id: next.node_id, agent_id: next.id,
        data: {
          instance_id: inst.id, old_node_id: row.node_id, old_instance_id: oldInst?.id ?? null,
          ...(other && { took_over: other.id }), agent: desiredRow(next),
        },
      });
      const boundAfter = boundInstance(next);
      const newStatus = agentStatus(next, nodeState(m.nodeRow(next.node_id), clock()), boundAfter);
      const oldInstStatus = oldInst ? (oldInst.status || 'unknown') : 'missing';
      const newInstStatus = boundAfter ? (boundAfter.status || 'unknown') : 'missing';
      let statusAt = event.at;
      if (oldInstStatus !== newInstStatus) {
        statusAt = m.append({
          type: 'status_changed', actor_id: callerId(caller), space_id: next.space_id, node_id: next.node_id, agent_id: next.id,
          data: { old: oldInstStatus, new: newInstStatus, instance_id: inst.id },
        }).at;
      }
      if (oldStatus !== newStatus) markStatus(next.id, statusAt);
      return agentRow(row.id);
    });
    return { agent: view(caller, updated, { detail: true }) };
  }

  // Body of POST (all of type and config required) or PUT (each optional) on a configured channel.
  function channelBody(body, { partial }) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail('bad_request', 'body must be an object');
    for (const k of Object.keys(body)) if (!['type', 'config', 'ord'].includes(k)) fail('bad_request', `unknown field ${k}`);
    if (!(partial && body.type === undefined) && !isChannelType(body.type)) fail('bad_request', 'type must match ^[a-z][a-z0-9-]{0,31}$');
    if (!(partial && body.config === undefined) && !isConfig(body.config)) fail('bad_request', `config must be a JSON object of at most ${MAX_CONFIG_BYTES} bytes`);
    if (body.ord !== undefined && !Number.isInteger(body.ord)) fail('bad_request', 'ord must be an integer');
    return body;
  }

  function manageable(caller, ref) {
    const row = resolveRef(caller, ref);
    if (!m.canDo(caller, 'manage', m.agentTarget(row))) fail('forbidden', 'operator on the agent required');
    return row;
  }

  const entryFor = (row, channelId) => channelEntries(row).find((c) => c.id === channelId);
  // Channel events carry the agent's node so the hub pushes it a new desired state.
  const channelEvent = (caller, row, type, data) => m.append({ type, actor_id: callerId(caller), space_id: row.space_id, node_id: row.node_id, agent_id: row.id, data });

  function requireAwakeForBuzz(row, type) {
    if (type === 'buzz' && row.asleep_at) fail('conflict', 'wake the agent before adding a Buzz channel');
  }

  function addChannel(caller, ref, body) {
    const row = manageable(caller, ref);
    const { type, config, ord = 0 } = channelBody(body, { partial: false });
    requireAwakeForBuzz(row, type);
    const id = uuidv7();
    m.tx(() => {
      db.prepare(`INSERT INTO channels (id, agent_id, type, config, source, state, ord, changed_at, created_by, created_at)
        VALUES (?,?,?,?,'configured','pending',?,?,?,?)`).run(id, row.id, type, JSON.stringify(config), ord, now(), callerId(caller), now());
      channelEvent(caller, row, 'channel_added', { channel_id: id, type, config, ord });
    });
    return { channel: entryFor(row, id) };
  }

  function configuredChannel(row, id) {
    const c = db.prepare("SELECT * FROM channels WHERE id = ? AND agent_id = ? AND source = 'configured'").get(id, row.id);
    if (!c) fail('not_found', `unknown configured channel ${id}`);
    return c;
  }

  // State, detail and changed_at belong to node reports (spec §4); an edit changes type, config and ord only.
  function updateChannel(caller, ref, id, body) {
    const row = manageable(caller, ref);
    const c = configuredChannel(row, id);
    const patch = channelBody(body, { partial: true });
    const old = { type: c.type, config: parse(c.config), ord: c.ord };
    const next = { type: patch.type ?? old.type, config: patch.config ?? old.config, ord: patch.ord ?? old.ord };
    if (next.type !== old.type) requireAwakeForBuzz(row, next.type);
    if (JSON.stringify(next) !== JSON.stringify(old)) {
      m.tx(() => {
        db.prepare('UPDATE channels SET type = ?, config = ?, ord = ? WHERE id = ?').run(next.type, JSON.stringify(next.config), next.ord, id);
        channelEvent(caller, row, 'channel_changed', { channel_id: id, old, new: next });
      });
    }
    return { channel: entryFor(row, id) };
  }

  function removeChannel(caller, ref, id) {
    const row = manageable(caller, ref);
    const c = configuredChannel(row, id);
    m.tx(() => {
      db.prepare('DELETE FROM channels WHERE id = ?').run(id);
      channelEvent(caller, row, 'channel_removed', { channel_id: id, type: c.type, config: parse(c.config) });
    });
  }

  return {
    agentRow, desiredRow, desiredChannels, channelEntries, nextRevision, markStatus, boundInstance, resolveRef, listAgents, getAgent,
    createAgent, updateAgent, retireAgent, wakeAgent, adoptAgent, rebindAgent, addChannel, updateChannel, removeChannel,
    normalize, adoptInstance, observedLabel, retireRow, wakeRow, reportsLoop, setReportsTo, describeRow, restoreRow,
    hostOf, launches, describesItself,
  };
}

module.exports = { agentsModel, nodeState, agentStatus, isChannelType, isConfig, isObject };
