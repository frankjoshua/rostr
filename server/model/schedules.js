'use strict';
const { isDeepStrictEqual } = require('node:util');
const { uuidv7 } = require('../ids');
const { fail } = require('./errors');
const { requireName } = require('./access');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const READ_ONLY = new Set(['id', 'space_slug', 'freshness', 'agents', 'hidden_agent_count', 'created_at', 'updated_at', 'created_by', 'updated_by']);
const FIELDS = ['space_id', 'name', 'source', 'enabled', 'definition', 'execution', 'observation', 'metadata'];
const SOURCE_KIND = /^[a-z][a-z0-9-]{0,31}$/;
const DATE_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)$/;

function object(value, field, keys) {
  if (!isObject(value)) fail('bad_request', `${field} must be a JSON object`);
  if (keys && Object.keys(value).some((k) => !keys.includes(k))) fail('bad_request', `unknown ${field} field`);
  return value;
}
function timestamp(value, field, nullable = true) {
  if (value === null && nullable) return null;
  const parts = typeof value === 'string' && DATE_TIME.exec(value);
  if (!parts) fail('bad_request', `${field} must be an ISO date-time${nullable ? ' or null' : ''}`);
  const [, year, month, day, hour, minute, second, zone] = parts;
  const y = Number(year);
  const days = +month === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28)
    : [4, 6, 9, 11].includes(+month) ? 30 : 31;
  if (+month < 1 || +month > 12 || +day < 1 || +day > days || +hour > 23 || +minute > 59 || +second > 59
    || (zone !== 'Z' && (+zone.slice(1, 3) > 23 || +zone.slice(4) > 59)) || !Number.isFinite(Date.parse(value))) {
    fail('bad_request', `${field} must be a valid ISO date-time`);
  }
  return new Date(value).toISOString();
}
function text(value, field, nullable = false) {
  if (nullable && value === null) return value;
  if (typeof value !== 'string') fail('bad_request', `${field} must be a string${nullable ? ' or null' : ''}`);
  return value;
}
// The authority is a native reference when supplied, not its changeable display label.
function authority(location) {
  return JSON.stringify([location.kind, location.kind === 'node' ? location.node_id : location.ref ?? (location.kind === 'unknown' ? '' : location.label)]);
}

function schedulesModel({ db, m, now, clock }) {
  const select = db.prepare('SELECT * FROM schedules WHERE id = ?');
  const targets = db.prepare('SELECT agent_id FROM schedule_agents WHERE schedule_id = ? ORDER BY ord');
  const targetIds = (id) => targets.all(id).map((r) => r.agent_id);
  const visible = (caller, row) => m.canDo(caller, 'see', { space: row.space_id });
  const requireManage = (caller, space) => {
    if (!m.canDo(caller, 'manage', { space })) fail('forbidden', 'operator on the space required');
  };
  function resolve(caller, id) {
    const row = select.get(id);
    if (!row || !visible(caller, row)) fail('not_found', 'unknown schedule');
    return row;
  }
  function stored(row) {
    return { space_id: row.space_id, name: row.name, source: JSON.parse(row.source), enabled: row.enabled === null ? null : !!row.enabled,
      definition: JSON.parse(row.definition), execution: { placement: JSON.parse(row.execution), agent_ids: targetIds(row.id) },
      observation: row.observation === null ? null : JSON.parse(row.observation), metadata: JSON.parse(row.metadata) };
  }
  function view(caller, row) {
    const record = stored(row);
    const agents = record.execution.agent_ids.map((id) => m.agentRow(id)).filter((a) => a && m.canDo(caller, 'see', m.agentTarget(a)))
      .map((a) => ({ id: a.id, name: a.name, space_slug: m.spaceRow(a.space_id).slug, retired: !!a.retired_at }));
    const hidden_agent_count = record.execution.agent_ids.length - agents.length;
    record.execution.agent_ids = agents.map((a) => a.id);
    const expiry = record.observation?.fresh_until;
    const freshness = expiry == null ? 'unknown' : clock() < Date.parse(expiry) ? 'fresh' : 'stale';
    return { id: row.id, ...record, space_slug: m.spaceRow(row.space_id).slug, freshness, agents, hidden_agent_count,
      created_at: row.created_at, updated_at: row.updated_at, created_by: row.created_by, updated_by: row.updated_by };
  }
  function location(value) {
    object(value, 'location', ['kind', 'node_id', 'label', 'ref']);
    if (!['node', 'pool', 'external', 'unknown'].includes(value.kind)) fail('bad_request', 'invalid location kind');
    const out = { kind: value.kind };
    if (value.kind === 'node') {
      if (typeof value.node_id !== 'string' || !value.node_id) fail('bad_request', 'node location requires node_id');
      const node = m.nodeRow(value.node_id);
      if (!node) fail('not_found', 'unknown location node');
      out.node_id = node.id;
      out.label = value.label === undefined ? node.name : text(value.label, 'location.label');
    } else {
      if (value.node_id !== undefined) fail('bad_request', 'node_id requires a node location');
      out.label = value.kind === 'unknown' && value.label === undefined ? 'Unknown' : text(value.label, 'location.label');
    }
    if (!out.label.trim()) fail('bad_request', 'location.label must be nonempty');
    if (value.ref !== undefined) {
      out.ref = text(value.ref, 'location.ref');
      if (!out.ref.trim()) fail('bad_request', 'location.ref must be nonempty');
    }
    return out;
  }
  function source(value, previous = {}) {
    object(value, 'source', ['kind', 'key', 'location', 'locator']);
    const next = { ...previous, ...value };
    if (typeof next.kind !== 'string' || !SOURCE_KIND.test(next.kind)) fail('bad_request', 'invalid source.kind');
    if (typeof next.key !== 'string' || !next.key.trim() || next.key.length > 512) fail('bad_request', 'source.key must be 1..512 characters');
    return { kind: next.kind, key: next.key, location: location(next.location), locator: object(next.locator === undefined ? {} : next.locator, 'source.locator') };
  }
  function definition(value, previous) {
    object(value, 'definition', ['native', 'timezone', 'summary']);
    const next = { ...previous, ...value };
    return { native: text(next.native, 'definition.native', true), timezone: text(next.timezone, 'definition.timezone', true), summary: text(next.summary, 'definition.summary') };
  }
  function target(caller, ref) {
    if (typeof ref !== 'string' || !ref) fail('bad_request', 'execution.agent_ids must contain agent references');
    try { return m.resolveRef(caller, ref).id; }
    catch (e) {
      if (e.code === 'not_found') fail('not_found', 'unknown target agent');
      if (e.code === 'ambiguous') fail('ambiguous', 'target agent name is ambiguous; use an id', e.extra);
      throw e;
    }
  }
  function execution(caller, value, previous) {
    object(value, 'execution', ['placement', 'agent_ids']);
    const next = { ...previous };
    if (Object.hasOwn(value, 'placement')) next.placement = location(value.placement);
    if (Object.hasOwn(value, 'agent_ids')) {
      if (!Array.isArray(value.agent_ids)) fail('bad_request', 'execution.agent_ids must be an array');
      next.agent_ids = [...new Set(value.agent_ids.map((ref) => target(caller, ref)))];
    }
    return next;
  }
  function observation(value) {
    if (value === null) return null;
    object(value, 'observation', ['observed_at', 'fresh_until', 'running_count', 'next_run_at', 'last_run']);
    const out = { observed_at: timestamp(value.observed_at, 'observation.observed_at', false),
      fresh_until: timestamp(value.fresh_until ?? null, 'observation.fresh_until'), running_count: value.running_count ?? null,
      next_run_at: timestamp(value.next_run_at ?? null, 'observation.next_run_at'), last_run: null };
    if (out.fresh_until !== null && Date.parse(out.fresh_until) < Date.parse(out.observed_at)) fail('bad_request', 'fresh_until cannot precede observed_at');
    if (out.running_count !== null && (!Number.isSafeInteger(out.running_count) || out.running_count < 0)) fail('bad_request', 'running_count must be a nonnegative safe integer or null');
    if (value.last_run != null) {
      const last = object(value.last_run, 'last_run', ['started_at', 'finished_at', 'outcome', 'exit_code', 'location']);
      out.last_run = { started_at: timestamp(last.started_at ?? null, 'last_run.started_at'), finished_at: timestamp(last.finished_at ?? null, 'last_run.finished_at'),
        outcome: last.outcome ?? null, exit_code: last.exit_code ?? null, location: last.location == null ? null : location(last.location) };
      if (![null, 'succeeded', 'failed'].includes(out.last_run.outcome)) fail('bad_request', 'last_run.outcome must be succeeded, failed or null');
      if (out.last_run.exit_code !== null && !Number.isInteger(out.last_run.exit_code)) fail('bad_request', 'last_run.exit_code must be an integer or null');
      if (out.last_run.started_at !== null && out.last_run.finished_at !== null && Date.parse(out.last_run.finished_at) < Date.parse(out.last_run.started_at)) fail('bad_request', 'finished_at cannot precede started_at');
    }
    return out;
  }
  function normalize(caller, body, previous) {
    object(body, 'body');
    const next = { ...previous };
    for (const [raw, value] of Object.entries(body)) {
      if (READ_ONLY.has(raw)) continue;
      const key = raw === 'space' ? 'space_id' : raw;
      switch (key) {
        case 'space_id': {
          if (typeof value !== 'string') fail('bad_request', 'space must be an id or slug');
          const space = m.spaceRow(value);
          if (!space) fail('not_found', 'unknown space');
          next.space_id = space.id; break;
        }
        case 'name': next.name = requireName(value); break;
        case 'source': next.source = source(value, previous.source); break;
        case 'enabled':
          if (value !== null && typeof value !== 'boolean') fail('bad_request', 'enabled must be true, false or null');
          next.enabled = value; break;
        case 'definition': next.definition = definition(value, previous.definition); break;
        case 'execution': next.execution = execution(caller, value, previous.execution); break;
        case 'observation': next.observation = observation(value); break;
        case 'metadata': next.metadata = object(value, 'metadata'); break;
        default: fail('bad_request', 'unknown schedule field');
      }
    }
    return next;
  }
  function columns(record) {
    return { ...record, source: JSON.stringify(record.source), source_kind: record.source.kind, source_key: record.source.key,
      authority: authority(record.source.location), enabled: record.enabled === null ? null : Number(record.enabled),
      definition: JSON.stringify(record.definition), execution: JSON.stringify(record.execution.placement),
      observation: record.observation === null ? null : JSON.stringify(record.observation), metadata: JSON.stringify(record.metadata) };
  }
  function requireUnique(record, id = null) {
    const duplicate = db.prepare('SELECT id FROM schedules WHERE space_id = ? AND source_kind = ? AND authority = ? AND source_key = ? AND (? IS NULL OR id != ?)')
      .get(record.space_id, record.source.kind, authority(record.source.location), record.source.key, id, id);
    if (duplicate) fail('conflict', 'native schedule identity already registered');
  }
  function associate(id, ids) {
    db.prepare('DELETE FROM schedule_agents WHERE schedule_id = ?').run(id);
    const insert = db.prepare('INSERT INTO schedule_agents (schedule_id, agent_id, ord) VALUES (?,?,?)');
    ids.forEach((agent, ord) => insert.run(id, agent, ord));
  }
  function createSchedule(caller, body) {
    object(body, 'body');
    if ((body.space == null && body.space_id == null) || body.name == null || body.source == null) fail('bad_request', 'space, name and source are required');
    const record = normalize(caller, body, { enabled: null, definition: { native: null, timezone: null, summary: '' },
      execution: { placement: { kind: 'unknown', label: 'Unknown' }, agent_ids: [] }, observation: null, metadata: {} });
    requireManage(caller, record.space_id);
    const id = uuidv7(), at = now(), actor = caller.principal.id;
    m.tx(() => {
      requireUnique(record);
      db.prepare(`INSERT INTO schedules (id, space_id, name, source, source_kind, source_key, authority, enabled, definition, execution, observation, metadata,
        created_at, updated_at, created_by, updated_by) VALUES (@id, @space_id, @name, @source, @source_kind, @source_key, @authority, @enabled, @definition,
        @execution, @observation, @metadata, @created_at, @updated_at, @created_by, @updated_by)`).run({ ...columns(record), id, created_at: at, updated_at: at, created_by: actor, updated_by: actor });
      associate(id, record.execution.agent_ids);
      m.append({ type: 'schedule_created', space_id: record.space_id, actor_id: actor, data: { schedule_id: id, name: record.name } });
    });
    return { schedule: view(caller, select.get(id)) };
  }
  function updateSchedule(caller, id, body) {
    const row = resolve(caller, id);
    requireManage(caller, row.space_id);
    const previous = stored(row), record = normalize(caller, body, previous);
    if (record.space_id !== row.space_id) requireManage(caller, record.space_id);
    const fields = FIELDS.filter((key) => !isDeepStrictEqual(previous[key], record[key]));
    if (!fields.length) return { schedule: view(caller, row) };
    m.tx(() => {
      requireUnique(record, id);
      db.prepare(`UPDATE schedules SET space_id = @space_id, name = @name, source = @source, source_kind = @source_kind,
        source_key = @source_key, authority = @authority, enabled = @enabled, definition = @definition, execution = @execution,
        observation = @observation, metadata = @metadata, updated_at = @updated_at, updated_by = @updated_by WHERE id = @id`)
        .run({ ...columns(record), id, updated_at: now(), updated_by: caller.principal.id });
      if (!isDeepStrictEqual(previous.execution.agent_ids, record.execution.agent_ids)) associate(id, record.execution.agent_ids);
      // Both spaces need a refresh on a move. Events contain no old/new projections or target identities.
      for (const space_id of new Set([row.space_id, record.space_id])) {
        const name = space_id === record.space_id ? record.name : row.name;
        m.append({ type: 'schedule_changed', space_id, actor_id: caller.principal.id, data: { schedule_id: id, name, fields } });
      }
    });
    return { schedule: view(caller, select.get(id)) };
  }
  // The record only: nothing on a native scheduler changes. The event carries what the other schedule events do.
  function removeSchedule(caller, id) {
    const row = resolve(caller, id);
    requireManage(caller, row.space_id);
    m.tx(() => {
      db.prepare('DELETE FROM schedule_agents WHERE schedule_id = ?').run(id);
      db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
      m.append({ type: 'schedule_removed', space_id: row.space_id, actor_id: caller.principal.id, data: { schedule_id: id, name: row.name } });
    });
  }
  function listSchedules(caller, q = {}) {
    if (q.freshness !== undefined && !['fresh', 'stale', 'unknown'].includes(q.freshness)) fail('bad_request', 'freshness must be fresh, stale or unknown');
    const agent = q.agent === undefined ? null : target(caller, q.agent);
    const space = q.space === undefined ? null : m.spaceRow(q.space)?.id;
    const schedules = db.prepare('SELECT * FROM schedules ORDER BY name, id').all().filter((row) => visible(caller, row)
      && (q.space === undefined || row.space_id === space) && (q.source === undefined || row.source_kind === q.source)
      && (agent === null || targetIds(row.id).includes(agent))).map((row) => view(caller, row))
      .filter((s) => (q.location === undefined || [s.source.location.node_id, s.source.location.label, s.source.location.ref].includes(q.location))
        && (q.freshness === undefined || s.freshness === q.freshness));
    return { schedules };
  }
  return { createSchedule, updateSchedule, removeSchedule, listSchedules, getSchedule: (caller, id) => ({ schedule: view(caller, resolve(caller, id)) }) };
}
module.exports = { schedulesModel };
