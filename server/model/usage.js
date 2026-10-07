'use strict';
const { fail } = require('./errors');

const ROLES = new Set(['main', 'advisor', 'subagent', 'helper']);
const TOKENS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'];
// Grouping keys of GET /v1/usage and the usage column each reads (agent and space come from the agent row).
const BY = { agent: null, space: null, node: 'node_id', role: 'role', name: 'name', model: 'model', hour: 'hour', session: 'session' };
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const isoHour = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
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
    const cols = by.map((k) => BY[k]).filter(Boolean);
    const rows = db.prepare(`SELECT u.agent_id ${cols.map((c) => `, u.${c}`).join('')},
      ${TOKENS.map((k) => `SUM(u.${k}) ${k}`).join(', ')}, TOTAL(u.cost) cost, SUM(u.cost IS NULL) unpriced
      FROM usage u JOIN agents a ON a.id = u.agent_id
      WHERE u.hour >= @from AND u.hour < @to AND (@space IS NULL OR a.space_id = @space) AND (@agent IS NULL OR u.agent_id = @agent)
        AND (@node IS NULL OR u.node_id = @node OR u.node_id IN (SELECT id FROM nodes WHERE name = @node))
      GROUP BY u.agent_id ${cols.map((c) => `, u.${c}`).join('')}`)
      .all({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), space: spaceId, agent: agentId, node: q.node || null });

    const agentOf = new Map();
    const agent = (id) => {
      if (!agentOf.has(id)) { const a = m.agentRow(id); agentOf.set(id, m.canDo(caller, 'see', m.agentTarget(a)) ? a : null); }
      return agentOf.get(id);
    };
    const groups = new Map();
    for (const r of rows) {
      const a = agent(r.agent_id);
      if (!a) continue;
      const keys = {};
      const order = [];
      for (const k of by) {
        if (k === 'agent') { keys.agent_id = a.id; keys.agent = a.name; order.push(a.name, a.id); }
        else if (k === 'space') { keys.space = m.spaceRow(a.space_id).slug; order.push(keys.space); }
        else if (k === 'node') { keys.node_id = r.node_id; keys.node = m.nodeRow(r.node_id).name; order.push(keys.node, r.node_id); }
        else { keys[k] = r[BY[k]] === '' ? null : r[BY[k]]; order.push(r[BY[k]]); }
      }
      const id = JSON.stringify(order);
      const g = groups.get(id) || { order, row: { ...keys, input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0, cost_complete: true } };
      for (const k of TOKENS) g.row[k] += r[k];
      g.row.cost += r.cost;
      if (r.unpriced) g.row.cost_complete = false;
      groups.set(id, g);
    }
    const out = [...groups.values()].sort((x, y) => compareKeys(x.order, y.order)).map((g) => g.row);
    return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), by, rows: out };
  }

  // Retention (ROSTR_USAGE_RETENTION_DAYS): drop buckets whose hour is older than `days`. Returns rows deleted.
  function pruneUsage(days) {
    return db.prepare('DELETE FROM usage WHERE hour < ?').run(new Date(clock() - days * DAY_MS).toISOString()).changes;
  }

  // GET /metrics figures: totals over every retained row per space, agent name and role.
  const usageMetrics = () => db.prepare(`SELECT s.slug space, a.name agent, u.role, ${TOKENS.map((k) => `SUM(u.${k}) ${k}`).join(', ')}, TOTAL(u.cost) cost
    FROM usage u JOIN agents a ON a.id = u.agent_id JOIN spaces s ON s.id = a.space_id GROUP BY s.slug, a.name, u.role ORDER BY 1, 2, 3`).all();

  return { recordUsage, publishUsage, subscribeUsage, usageFrameFor, listUsage, pruneUsage, usageMetrics };
}

module.exports = { usageModel, TOKENS };
