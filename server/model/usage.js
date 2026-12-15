'use strict';
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { fail } = require('./errors');

const ROLES = new Set(['main', 'advisor', 'subagent', 'helper']);
const TOKENS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'];
// Each grouping key's output columns in sort order. Names can tie; the ids break ties.
const BY = {
  agent: { agent: 'a.name', agent_id: 'u.agent_id' }, space: { space: 's.slug' }, node: { node: 'n.name', node_id: 'u.node_id' },
  role: { role: 'u.role' }, name: { name: 'u.name' }, model: { model: 'u.model' }, hour: { hour: 'u.hour' }, session: { session: 'u.session' },
};
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_GROUPS = 10_000;
const METRICS_REUSE_MS = 60_000;
// No bucket holds more tokens than this, so SQLite's 64-bit SUM over any number of buckets a server can hold stays exact.
const MAX_COUNT = 2 ** 40;
const isoHour = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const isCount = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_COUNT;
const isCost = (v) => v == null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
const isLabel = (v) => v == null || typeof v === 'string';

// A report.usage item as stored, or null when malformed. name and model are '' for none: they are part of
// the primary key, and SQLite never finds a NULL key equal to another NULL.
function usageItem(u) {
  if (!u || typeof u !== 'object' || typeof u.session !== 'string' || !u.session || !ROLES.has(u.role)) return null;
  if (!isLabel(u.name) || !isLabel(u.model) || !TOKENS.every((k) => isCount(u[k])) || !isCost(u.cost)) return null;
  const ms = typeof u.hour === 'string' ? Date.parse(u.hour) : NaN;
  if (!Number.isFinite(ms) || ms % HOUR_MS) return null;
  const item = { agent_id: u.agent_id, session: u.session, role: u.role, name: u.name ?? '', model: u.model ?? '', hour: isoHour(ms), cost: u.cost ?? null };
  for (const k of TOKENS) item[k] = u[k];
  return item;
}

// Token usage per agent (contract: usage tracking). The server stores the bucket totals nodes report and
// sums them; it never reads an agent's own files.
function usageModel(ctx) {
  const { db, now, clock, m } = ctx;
  const listeners = new Set();
  let totals = [];
  let totalsAt = -Infinity;
  const KEY = 'agent_id = @agent_id AND session = @session AND role = @role AND name = @name AND model = @model AND hour = @hour';

  // Inside applyReport's transaction. Upserts the items of the node's own live agents (`agents`: id → row)
  // and returns the usage frame (per-agent deltas against the stored values), or null when nothing changed.
  function recordUsage(nodeId, agents, reported) {
    const select = db.prepare(`SELECT * FROM usage WHERE ${KEY}`);
    const upsert = db.prepare(`INSERT INTO usage (node_id, agent_id, session, role, name, model, hour, input, output, cache_read, cache_write, reasoning, cost, updated_at)
      VALUES (@node_id, @agent_id, @session, @role, @name, @model, @hour, @input, @output, @cache_read, @cache_write, @reasoning, @cost, @updated_at)
      ON CONFLICT (agent_id, session, role, name, model, hour) DO UPDATE SET node_id = excluded.node_id, input = excluded.input,
      output = excluded.output, cache_read = excluded.cache_read, cache_write = excluded.cache_write, reasoning = excluded.reasoning,
      cost = excluded.cost, updated_at = excluded.updated_at`);
    const at = now();
    const deltas = new Map();
    for (const raw of reported) {
      const u = agents.has(raw?.agent_id) ? usageItem(raw) : null;
      if (!u) continue;
      const old = select.get(u);
      if (old && old.cost === u.cost && TOKENS.every((k) => old[k] === u[k])) continue;
      upsert.run({ ...u, node_id: nodeId, updated_at: at });
      const agent = agents.get(u.agent_id);
      const d = deltas.get(agent.id) || { agent_id: agent.id, space_id: agent.space_id, input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0 };
      for (const k of TOKENS) d[k] += u[k] - (old?.[k] ?? 0);
      d.cost += (u.cost ?? 0) - (old?.cost ?? 0); // unknown cost counts as 0
      deltas.set(agent.id, d);
    }
    const changed = [...deltas.values()].filter((d) => d.cost || TOKENS.some((k) => d[k]));
    return changed.length ? { node_id: nodeId, agents: changed } : null;
  }

  // Ephemeral: frames go to live subscribers (the SSE stream) and are never stored.
  function publishUsage(frame) {
    for (const listener of listeners) {
      try { listener(frame); } catch (e) { console.error('usage listener failed', e); }
    }
  }
  function subscribeUsage(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function usageFrameFor(caller, frame) {
    const agents = frame.agents.filter((d) => { const a = m.agentRow(d.agent_id); return !!a && m.canDo(caller, 'see', m.agentTarget(a)); });
    return agents.length ? { node_id: frame.node_id, agents } : null;
  }

  function isoParam(value, name) {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) fail('bad_request', `${name} must be an ISO time`);
    return ms;
  }

  // A cursor may contain a session path: keep it out of URL logs. The key lives for one server run.
  const cursorKey = randomBytes(32);
  function encodeCursor(scope, position) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cursorKey, iv);
    cipher.setAAD(scope);
    const data = cipher.update(JSON.stringify(position));
    return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }

  function decodeCursor(scope, cursor) {
    const data = Buffer.from(cursor, 'base64url');
    if (data.length <= 28 || data.toString('base64url') !== cursor) fail('bad_request', 'invalid usage cursor');
    const cipher = createDecipheriv('aes-256-gcm', cursorKey, data.subarray(0, 12));
    cipher.setAAD(scope);
    cipher.setAuthTag(data.subarray(-16));
    const text = cipher.update(data.subarray(12, -16));
    try { cipher.final(); } catch { fail('bad_request', 'invalid usage cursor for this query'); }
    return JSON.parse(text.toString());
  }

  // Buckets whose hour starts in [from, to), summed per `by` keys, over agents the caller may see.
  function listUsage(caller, q = {}) {
    const paged = q.limit != null;
    const limit = paged ? Number(q.limit) : MAX_GROUPS;
    if (paged && (!/^\d+$/.test(q.limit) || limit < 1 || limit > MAX_GROUPS)) fail('bad_request', `limit must be an integer from 1 to ${MAX_GROUPS}`);
    if (q.cursor != null && !paged) fail('bad_request', 'cursor requires limit');
    const by = q.by == null ? ['agent'] : [...new Set(String(q.by).split(',').map((s) => s.trim()).filter(Boolean))];
    if (!by.length || by.some((k) => !Object.hasOwn(BY, k))) fail('bad_request', `by must be a comma list of ${Object.keys(BY).join(', ')}`);
    const spaceId = q.space ? m.spaceRow(q.space)?.id ?? fail('not_found', `unknown space ${q.space}`) : null;
    const agentId = q.agent ? m.resolveRef(caller, q.agent).id : null;
    const node = q.node || null;
    const scope = paged ? Buffer.from(JSON.stringify([caller.principal.id, by, spaceId, agentId, node])) : null;
    const position = q.cursor == null ? null : decodeCursor(scope, q.cursor);
    const toMs = q.to ? isoParam(q.to, 'to') : position?.toMs ?? clock();
    const fromMs = q.from ? isoParam(q.from, 'from') : position?.fromMs ?? toMs - DAY_MS;
    if (fromMs > toMs) fail('bad_request', 'from is after to');
    if (position && (fromMs !== position.fromMs || toMs !== position.toMs)) fail('bad_request', 'usage cursor window changed');
    const from = new Date(fromMs).toISOString();
    const to = new Date(toMs).toISOString();
    // Only the buckets of agents the caller may see are summed, so hidden agents neither show nor count towards the cap.
    // `+u.agent_id` keeps the search on the hour index: the window, not an agent's whole history, bounds what is read.
    const agents = db.prepare(`SELECT * FROM agents a WHERE (@space IS NULL OR a.space_id = @space) AND (@agent IS NULL OR a.id = @agent)
      AND EXISTS (SELECT 1 FROM usage u WHERE u.agent_id = a.id)`).all({ space: spaceId, agent: agentId })
      .filter((a) => m.canDo(caller, 'see', m.agentTarget(a))).map((a) => a.id);
    // Seek on the exact GROUP BY tuple before summing. All columns are non-null, including '' for a missing label.
    const columns = Object.assign({}, ...by.map((k) => BY[k]));
    const keys = Object.keys(columns);
    const order = Object.values(columns).join(', ');
    const params = { from, to, agents: JSON.stringify(agents), node, count: limit + 1 };
    if (position) keys.forEach((k, i) => { params[`after_${k}`] = position.after[i]; });
    const rows = db.prepare(`SELECT ${keys.map((k) => `${columns[k]} AS ${k}`).join(', ')},
      ${TOKENS.map((k) => `SUM(u.${k}) ${k}`).join(', ')}, TOTAL(u.cost) cost, MIN(u.cost IS NOT NULL) cost_complete
      FROM usage u JOIN agents a ON a.id = u.agent_id
      ${by.includes('space') ? 'JOIN spaces s ON s.id = a.space_id' : ''}
      ${by.includes('node') ? 'JOIN nodes n ON n.id = u.node_id' : ''}
      WHERE u.hour >= @from AND u.hour < @to AND +u.agent_id IN (SELECT value FROM json_each(@agents))
        AND (@node IS NULL OR u.node_id = @node OR u.node_id IN (SELECT id FROM nodes WHERE name = @node))
        ${position ? `AND (${order}) > (${keys.map((k) => `@after_${k}`).join(', ')})` : ''}
      GROUP BY ${order} ORDER BY ${order} LIMIT @count`).all(params);
    const page = { from, to, by, rows };
    if (paged) page.next = null;
    if (rows.length > limit) {
      if (!paged) fail('too_many_rows', `more than ${MAX_GROUPS} rows: use limit to page, narrow from and to, filter by space, agent or node, or group by fewer keys`, { limit: MAX_GROUPS });
      rows.pop();
      page.next = encodeCursor(scope, { fromMs, toMs, after: keys.map((k) => rows.at(-1)[k]) });
    }
    for (const row of rows) {
      if (row.name === '') row.name = null;
      if (row.model === '') row.model = null;
      row.cost_complete = !!row.cost_complete;
    }
    return page;
  }

  // Retention (ROSTR_USAGE_RETENTION_DAYS): drop buckets whose hour is older than `days`. Returns rows deleted.
  function pruneUsage(days) {
    return db.prepare('DELETE FROM usage WHERE hour < ?').run(new Date(clock() - days * DAY_MS).toISOString()).changes;
  }

  // GET /metrics figures: totals over every retained row per space, agent name and role. /metrics needs no credential
  // and this sums the whole table, so the totals are read once a minute at most: a scrape may show them up to a minute
  // old. An empty result is not kept (an empty table costs nothing to sum), so the first usage shows at once.
  function usageMetrics() {
    if (!totals.length || clock() - totalsAt >= METRICS_REUSE_MS) {
      totals = db.prepare(`SELECT s.slug space, a.name agent, u.role, ${TOKENS.map((k) => `SUM(u.${k}) ${k}`).join(', ')}, TOTAL(u.cost) cost
        FROM usage u JOIN agents a ON a.id = u.agent_id JOIN spaces s ON s.id = a.space_id GROUP BY s.slug, a.name, u.role ORDER BY 1, 2, 3`).all();
      totalsAt = clock();
    }
    return totals;
  }

  return { recordUsage, publishUsage, subscribeUsage, usageFrameFor, listUsage, pruneUsage, usageMetrics };
}

module.exports = { usageModel, TOKENS };
