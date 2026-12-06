'use strict';
const { fail } = require('./errors');

const ROLES = new Set(['main', 'advisor', 'subagent', 'helper']);
const TOKENS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'];
// Grouping keys of GET /v1/usage and the column each groups by (u: the bucket, a: its agent).
const BY = { agent: 'u.agent_id', space: 'a.space_id', node: 'u.node_id', role: 'u.role', name: 'u.name', model: 'u.model', hour: 'u.hour', session: 'u.session' };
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

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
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

  // Buckets whose hour starts in [from, to), summed per `by` keys, over agents the caller may see.
  function listUsage(caller, q = {}) {
    const toMs = q.to ? isoParam(q.to, 'to') : clock();
    const fromMs = q.from ? isoParam(q.from, 'from') : toMs - DAY_MS;
    if (fromMs > toMs) fail('bad_request', 'from is after to');
    const by = q.by == null ? ['agent'] : [...new Set(String(q.by).split(',').map((s) => s.trim()).filter(Boolean))];
    if (!by.length || by.some((k) => !Object.hasOwn(BY, k))) fail('bad_request', `by must be a comma list of ${Object.keys(BY).join(', ')}`);
    const spaceId = q.space ? m.spaceRow(q.space)?.id ?? fail('not_found', `unknown space ${q.space}`) : null;
    const agentId = q.agent ? m.resolveRef(caller, q.agent).id : null;
    // Only the buckets of agents the caller may see are summed, so hidden agents neither show nor count towards the cap.
    // `+u.agent_id` keeps the search on the hour index: the window, not an agent's whole history, bounds what is read.
    const agents = new Map(db.prepare(`SELECT * FROM agents a WHERE (@space IS NULL OR a.space_id = @space) AND (@agent IS NULL OR a.id = @agent)
      AND EXISTS (SELECT 1 FROM usage u WHERE u.agent_id = a.id)`).all({ space: spaceId, agent: agentId })
      .filter((a) => m.canDo(caller, 'see', m.agentTarget(a))).map((a) => [a.id, a]));
    const rows = db.prepare(`SELECT ${by.map((k, i) => `${BY[k]} k${i}`).join(', ')},
      ${TOKENS.map((k) => `SUM(u.${k}) ${k}`).join(', ')}, TOTAL(u.cost) cost, SUM(u.cost IS NULL) unpriced
      FROM usage u JOIN agents a ON a.id = u.agent_id
      WHERE u.hour >= @from AND u.hour < @to AND +u.agent_id IN (SELECT value FROM json_each(@agents))
        AND (@node IS NULL OR u.node_id = @node OR u.node_id IN (SELECT id FROM nodes WHERE name = @node))
      GROUP BY ${by.map((_, i) => `k${i}`).join(', ')} LIMIT ${MAX_GROUPS + 1}`)
      .all({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), agents: JSON.stringify([...agents.keys()]), node: q.node || null });
    // Its own code: the request is well formed, it only asks for more than one answer holds.
    if (rows.length > MAX_GROUPS) {
      fail('too_many_rows', `more than ${MAX_GROUPS} rows: narrow from and to, filter by space, agent or node, or group by fewer keys`, { limit: MAX_GROUPS });
    }
    // Names for the ids the rows carry, read once for the page.
    const named = (table, column) => new Map(db.prepare(`SELECT id, ${column} name FROM ${table}`).all().map((r) => [r.id, r.name]));
    const spaces = by.includes('space') ? named('spaces', 'slug') : null;
    const nodes = by.includes('node') ? named('nodes', 'name') : null;
    const out = rows.map((r) => {
      const keys = {};
      const order = [];
      by.forEach((k, i) => {
        const v = r[`k${i}`];
        if (k === 'agent') { keys.agent_id = v; keys.agent = agents.get(v).name; order.push(keys.agent, v); }
        else if (k === 'space') { keys.space = spaces.get(v); order.push(keys.space); }
        else if (k === 'node') { keys.node_id = v; keys.node = nodes.get(v); order.push(keys.node, v); }
        else { keys[k] = v === '' ? null : v; order.push(v); }
      });
      const row = { ...keys };
      for (const k of TOKENS) row[k] = r[k];
      return { order, row: Object.assign(row, { cost: r.cost, cost_complete: !r.unpriced }) };
    }).sort((x, y) => compareKeys(x.order, y.order)).map((g) => g.row);
    return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), by, rows: out };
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
