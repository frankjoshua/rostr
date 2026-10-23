'use strict';
// Token usage per agent for report.usage. The readers (omp.js, claude.js, codex.js) know where an agent
// kind keeps its session files and what a usage line looks like; this file reads those files
// incrementally and keeps, per key (agent, session, role, name, model, UTC hour), the FULL total, which
// the server stores by replacing. Usage counters, costs and model identifiers are reported, not transcript content.
//
// State (usage.json): files[fileKey] = {ino, offset, skip, seen, x} per (agent, file), where x is the
// reader's own memory (codex: last cumulative count; claude: recent message ids); keys[key] = {at, by:
// {fileKey: [input, output, cache_read, cache_write, reasoning, cost|null]}} for keys touched in the last
// 48 h; dirty = keys changed but not yet handed out. Totals are kept per file so a replaced or shrunk
// file is reread from 0 without counting it twice, and lost state rereads everything to the same totals.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const READERS = { omp: require('./omp'), claude: require('./claude'), codex: require('./codex') };
const PASS_BYTES = 16 * 1024 * 1024;  // per pass, so a first scan of a big file spreads over passes
const KEEP_MS = 48 * 3600_000;
const FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'];

const emptyState = () => ({ files: {}, keys: {}, dirty: [] });
// Lookups that never change for a running node (a session id's file, a rollout's first line): cached
// for the life of the process.
const LOOKUPS = new Map();

function hourOf(ts) {
  const t = typeof ts === 'string' ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? new Date(t - (t % 3600_000)).toISOString().replace('.000Z', 'Z') : null;
}

function price(prices, model, v) {
  const p = prices[model];
  return p ? (v[0] * p.input + v[1] * p.output + v[2] * p.cache_read + v[3] * p.cache_write) / 1e6 : null;
}

const keyOf = (u) => JSON.stringify([u.agent_id, u.session, u.role, u.name, u.model, u.hour]);

// Bound agents with a reader. desired: buildInput's desired (profile env included); bindings: {id: {pane_id}};
// observed: herdr panes. The pane's live session ref wins over the one the server has recorded.
function usageAgents(desired, bindings, observed) {
  const paneOf = new Map(observed.map((p) => [p.pane_id, p]));
  return desired.filter((d) => bindings[d.id] && READERS[d.kind]).map((d) => {
    const p = paneOf.get(bindings[d.id].pane_id);
    return {
      agent_id: d.id, kind: d.kind, cwd: d.cwd || p?.cwd || null, env: d.env || {},
      session: (p?.kind === d.kind && p.session_id) || d.session_id || null,
    };
  });
}

// Helpers the readers share, handed to them in ctx.
function newestJsonl(dir) {
  let best = null, bestMs = -1;
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue;
    const file = path.join(dir, n);
    try { const st = fs.statSync(file); if (st.isFile() && st.mtimeMs > bestMs) { best = file; bestMs = st.mtimeMs; } } catch { /* gone */ }
  }
  return best;
}

function firstLine(file, max = 1024 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    const nl = buf.subarray(0, n).indexOf(10);
    return nl < 0 ? null : buf.toString('utf8', 0, nl);
  } finally { fs.closeSync(fd); }
}

function cached(key, find) {
  if (LOOKUPS.has(key)) return LOOKUPS.get(key);
  const v = find();
  if (v != null) LOOKUPS.set(key, v);
  return v ?? null;
}

const readerContext = (home) => ({ home, cached, newestJsonl, firstLine });

// One pass. agents: usageAgents(); state: usage.json (mutated). Returns report.usage items for the keys
// that changed and whose files are all read up to date (a key fed by a file still being caught up waits,
// so the server never gets a partial total).
function collectUsage(agents, state, { prices = {}, now = Date.now(), home = os.homedir(), budget = PASS_BYTES, meter = null, log = () => {} } = {}) {
  const ctx = readerContext(home);
  const dirty = new Set(state.dirty);
  const behind = new Set();
  let left = Math.min(budget, meter?.left ?? budget);

  function forget(fk) {
    for (const [k, e] of Object.entries(state.keys)) if (e.by[fk]) { delete e.by[fk]; dirty.add(k); }
  }
  function add(fk, agentId, session, e) {
    const hour = hourOf(e.at);
    const v = e.v;
    if (!hour || v.every((n) => n === 0)) return;
    const cost = typeof e.cost === 'number' && Number.isFinite(e.cost) ? e.cost : price(prices, e.model, v);
    const k = keyOf({ agent_id: agentId, session, role: e.role, name: e.name ?? null, model: e.model ?? null, hour });
    const entry = state.keys[k] ??= { at: now, by: {} };
    entry.at = now;
    const c = entry.by[fk] ??= [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 5; i++) c[i] += v[i];
    c[5] = c[5] === null || cost === null ? null : c[5] + cost;
    dirty.add(k);
  }

  for (const a of agents) {
    try {
      const reader = READERS[a.kind];
      const found = reader.locate(a, ctx);
      if (!found) continue;
      for (const file of found.files) {
        const fk = `${a.agent_id} ${file.path}`;
        let st;
        try { st = fs.statSync(file.path); } catch { continue; }
        let f = state.files[fk];
        if (!f || f.ino !== st.ino || st.size < f.offset) { // new, replaced or shrunk: read again from 0
          forget(fk);
          f = state.files[fk] = { ino: st.ino, offset: 0, skip: false, seen: now, x: {} };
        }
        f.seen = now;
        if (st.size === f.offset) continue;
        if (left <= 0) { behind.add(fk); continue; }
        const r = readNew(file.path, f, st.size, left, budget, (text) => {
          let obj;
          try { obj = JSON.parse(text); } catch { return; }
          let entries;
          try { entries = reader.line(obj, file, f.x); } catch { return; }
          for (const e of entries) add(fk, a.agent_id, found.session, e);
        });
        left -= r.bytes;
        if (r.behind) behind.add(fk);
      }
    } catch (e) {
      log(`usage: ${a.kind} agent ${a.agent_id}: ${e.message}`);
    }
  }

  for (const [k, e] of Object.entries(state.keys)) if (e.at < now - KEEP_MS && !dirty.has(k)) delete state.keys[k];
  for (const [fk, f] of Object.entries(state.files)) if (f.seen < now - KEEP_MS) delete state.files[fk];

  const items = [];
  for (const k of dirty) {
    const by = state.keys[k]?.by || {};
    if (Object.keys(by).some((fk) => behind.has(fk))) continue;
    dirty.delete(k);
    const t = [0, 0, 0, 0, 0, 0];
    for (const c of Object.values(by)) {
      for (let i = 0; i < 5; i++) t[i] += c[i];
      t[5] = t[5] === null || c[5] === null ? null : t[5] + c[5];
    }
    const [agent_id, session, role, name, model, hour] = JSON.parse(k);
    const item = { agent_id, session, role, name, model, hour };
    FIELDS.forEach((f, i) => { item[f] = Math.max(0, t[i]); });
    item.cost = t[5] === null ? null : Math.max(0, Math.round(t[5] * 1e9) / 1e9);
    items.push(item);
  }
  state.dirty = [...dirty];
  if (meter) meter.left = left;
  return items;
}

// Read complete lines from f.offset, at most `left` bytes. A line longer than a whole pass's budget can
// never complete, so it is skipped (f.skip: drop bytes up to the next newline). A trailing partial line
// (the agent mid-write) is left for the next pass. behind: the budget cut this read short.
function readNew(file, f, size, left, budget, onLine) {
  const offset = f.offset;
  const want = Math.min(size - f.offset, left);
  const buf = Buffer.allocUnsafe(want);
  const fd = fs.openSync(file, 'r');
  let n;
  try { n = fs.readSync(fd, buf, 0, want, f.offset); } finally { fs.closeSync(fd); }
  const b = buf.subarray(0, n);
  const behind = size - f.offset > want;
  let start = 0;
  if (f.skip) {
    const nl = b.indexOf(10);
    if (nl < 0) { f.offset += n; return { bytes: n, behind }; }
    f.skip = false;
    start = nl + 1;
  }
  const end = b.lastIndexOf(10);
  if (end < start) {
    if (start === 0 && n >= budget) { f.offset += n; f.skip = true; }
    else f.offset += start;
    return { bytes: n, behind };
  }
  for (let pos = start; pos <= end;) {
    const nl = b.indexOf(10, pos);
    if (nl > pos) onLine(b.toString('utf8', pos, nl), offset + pos);
    pos = nl + 1;
  }
  f.offset += end + 1;
  return { bytes: n, behind };
}

module.exports = { collectUsage, usageAgents, emptyState, keyOf, hourOf, PASS_BYTES, readNew, readerContext, READERS };
