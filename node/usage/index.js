'use strict';
// Token usage per agent for report.usage. The readers (omp.js, claude.js, codex.js) know where an agent
// kind keeps its session files and what a usage line looks like; this file reads those files
// incrementally and keeps, per key (agent, session, role, name, model, UTC hour), the FULL total, which
// the server stores by replacing. Usage counters, costs and model identifiers are reported, not transcript content.
//
// State (usage.json): v = the layout's version; files[path] = {ino, offset, skip, long, seen, x} per
// session file, whichever agent it is counted for, so a file that passes to another agent is read on from
// where it was, never counted again; x is the reader's own memory (codex: last cumulative count; claude:
// recent message ids); keys[key] = {at, by: {path: [input, output, cache_read, cache_write, reasoning,
// cost|null]}} for keys touched in the last 48 h; dirty = keys changed but not yet handed out; start = the
// agent the next pass begins with. Totals are kept per file so a replaced or shrunk file is reread from 0
// without counting it twice, and lost state rereads everything to the same totals. A pass that reads
// nothing leaves the state as it was (seen moves once an hour), so the file need not be written again.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const READERS = { omp: require('./omp'), claude: require('./claude'), codex: require('./codex') };
const VERSION = 2;
const PASS_BYTES = 16 * 1024 * 1024;  // per pass, so a first scan of a big file spreads over passes
const KEEP_MS = 48 * 3600_000;
const HOUR_MS = 3600_000;
const MISS_MS = 30_000;
const FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'];

const emptyState = () => ({ v: VERSION, files: {}, keys: {}, dirty: [] });
// Lookups (a session id's file, a rollout's first line). What was found never changes for a running node
// and is kept for the life of the process; what was not (a file not written yet) is asked again after MISS_MS.
const LOOKUPS = new Map();
const MISSES = new Map();             // key → when it was last not found

function hourOf(ts) {
  const t = typeof ts === 'string' ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? new Date(t - (t % 3600_000)).toISOString().replace('.000Z', 'Z') : null;
}

function price(prices, model, v) {
  const p = prices[model];
  return p ? (v[0] * p.input + v[1] * p.output + v[2] * p.cache_read + v[3] * p.cache_write) / 1e6 : null;
}

const keyOf = (u) => JSON.stringify([u.agent_id, u.session, u.role, u.name, u.model, u.hour]);

// Bound agents with a reader. desired: buildInput's desired (profile env included); bindings: {id: {instance_id}};
// observed: the host's instances. The instance's live session ref wins over the one the server has recorded.
// Only on a host whose session ids are the agent programs' own (traits.sessions 'native'): the caller's rule.
function usageAgents(desired, bindings, observed) {
  const byId = new Map(observed.map((p) => [p.id, p]));
  return desired.filter((d) => bindings[d.id] && READERS[d.kind]).map((d) => {
    const p = byId.get(bindings[d.id].instance_id);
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

// Read in small steps: most first lines are short, and this runs once per file looked at.
function firstLine(file, max = 1024 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const parts = [];
    for (let pos = 0; pos < max;) {
      const buf = Buffer.allocUnsafe(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      const nl = buf.subarray(0, n).indexOf(10);
      if (nl >= 0) return Buffer.concat([...parts, buf.subarray(0, nl)]).toString('utf8');
      if (!n) break;
      parts.push(buf.subarray(0, n));
      pos += n;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

function cached(key, find, now) {
  if (LOOKUPS.has(key)) return LOOKUPS.get(key);
  const age = now - MISSES.get(key);
  if (age >= 0 && age < MISS_MS) return null;
  const v = find() ?? null;
  if (v === null) MISSES.set(key, now);
  else { LOOKUPS.set(key, v); MISSES.delete(key); }
  return v;
}

const readerContext = (home, now = Date.now()) => ({ home, cached: (key, find) => cached(key, find, now), newestJsonl, firstLine });

// The agents in the order a pass reads them: from state.start, the agent after the one the budget last ran
// out on, so one large backlog cannot keep the agents listed after it waiting pass after pass.
function inTurn(agents, state) {
  const i = agents.findIndex((a) => a.agent_id === state.start);
  return i > 0 ? [...agents.slice(i), ...agents.slice(0, i)] : agents;
}

// Version 1 kept a cursor per (agent, file) under "<agent id> <path>". One cursor per file now; where two
// agents had read the same file, the cursor further on stays, so nothing is read again.
function upgrade(state) {
  const pathOf = (fk) => fk.slice(fk.indexOf(' ') + 1);
  const files = {};
  for (const [fk, f] of Object.entries(state.files || {})) {
    const p = pathOf(fk);
    if (!files[p] || files[p].offset < f.offset) files[p] = f;
  }
  state.files = files;
  state.keys ??= {};
  for (const e of Object.values(state.keys)) e.by = Object.fromEntries(Object.entries(e.by).map(([fk, c]) => [pathOf(fk), c]));
  state.dirty ??= [];
  state.v = VERSION;
}

// One pass. agents: usageAgents(); state: usage.json (mutated). Returns report.usage items for the keys
// that changed, of agents whose files are all read up to date (while one of an agent's files is still
// being caught up its keys wait, so the server never gets a partial total).
function collectUsage(agents, state, { prices = {}, now = Date.now(), home = os.homedir(), budget = PASS_BYTES, meter = null, usageSessions, log = () => {} } = {}) {
  if (state.v !== VERSION) upgrade(state);
  const ctx = readerContext(home, now);
  const dirty = new Set(state.dirty);
  const behind = new Set(); // agents with a file not read to its end
  let left = Math.min(budget, meter?.left ?? budget);

  function forget(file) {
    for (const [k, e] of Object.entries(state.keys)) if (e.by[file]) { delete e.by[file]; dirty.add(k); }
  }
  function add(file, agentId, session, e) {
    const hour = hourOf(e.at);
    const v = e.v;
    if (!hour || v.every((n) => n === 0)) return;
    const cost = typeof e.cost === 'number' && Number.isFinite(e.cost) ? e.cost : price(prices, e.model, v);
    const k = keyOf({ agent_id: agentId, session, role: e.role, name: e.name ?? null, model: e.model ?? null, hour });
    const entry = state.keys[k] ??= { at: now, by: {} };
    entry.at = now;
    const c = entry.by[file] ??= [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 5; i++) c[i] += v[i];
    c[5] = c[5] === null || cost === null ? null : c[5] + cost;
    dirty.add(k);
  }

  // A session file is counted for one agent. Those that name their session choose first; an agent without
  // a reference gets the newest file in its folder only when no other agent has it, else nothing: the
  // next newest may be anyone's old session.
  const taken = new Set();
  const located = new Map();
  for (const a of [...agents.filter((x) => x.session), ...agents.filter((x) => !x.session)]) {
    try {
      const found = READERS[a.kind].locate(a, ctx);
      if (!found || taken.has(found.files[0].path)) continue;
      taken.add(found.files[0].path);
      located.set(a, found);
      // Without a host reference only the reader knows which session it charges, even on a quiet pass.
      if (!a.session && usageSessions) usageSessions[a.agent_id] = found.session;
    } catch (e) {
      log(`usage: ${a.kind} agent ${a.agent_id}: ${e.message}`);
    }
  }

  const order = inTurn(agents, state);
  for (const [i, a] of order.entries()) {
    const found = located.get(a);
    if (!found) continue;
    const had = left > 0;
    try {
      const reader = READERS[a.kind];
      for (const file of found.files) {
        let st;
        try { st = fs.statSync(file.path); } catch { continue; }
        let f = state.files[file.path];
        if (!f || f.ino !== st.ino || st.size < f.offset) { // new, replaced or shrunk: read again from 0
          forget(file.path);
          f = state.files[file.path] = { ino: st.ino, offset: 0, skip: false, seen: now, x: {} };
        }
        if (now - f.seen >= HOUR_MS) f.seen = now;
        if (st.size === f.offset) {
          // untouched for an hour: no line can still follow for what the reader last remembered of it
          if (now - st.mtimeMs > HOUR_MS) reader.idle?.(f.x);
          continue;
        }
        if (left <= 0) { behind.add(a.agent_id); continue; }
        const r = readNew(file.path, f, st.size, left, budget, (text) => {
          let obj;
          try { obj = JSON.parse(text); } catch { return; }
          let entries;
          try { entries = reader.line(obj, file, f.x); } catch { return; }
          for (const e of entries) add(file.path, a.agent_id, found.session, e);
        });
        left -= r.bytes;
        if (r.behind) behind.add(a.agent_id);
      }
    } catch (e) {
      log(`usage: ${a.kind} agent ${a.agent_id}: ${e.message}`);
    }
    if (had && left <= 0) state.start = order[(i + 1) % order.length].agent_id;
  }

  for (const [k, e] of Object.entries(state.keys)) if (e.at < now - KEEP_MS && !dirty.has(k)) delete state.keys[k];
  for (const [file, f] of Object.entries(state.files)) if (f.seen < now - KEEP_MS) delete state.files[file];

  const items = [];
  for (const k of dirty) {
    const [agent_id, session, role, name, model, hour] = JSON.parse(k);
    if (behind.has(agent_id)) continue;
    dirty.delete(k);
    const t = [0, 0, 0, 0, 0, 0];
    for (const c of Object.values(state.keys[k]?.by || {})) {
      for (let i = 0; i < 5; i++) t[i] += c[i];
      t[5] = t[5] === null || c[5] === null ? null : t[5] + c[5];
    }
    const item = { agent_id, session, role, name, model, hour };
    FIELDS.forEach((f, i) => { item[f] = Math.max(0, t[i]); });
    item.cost = t[5] === null ? null : Math.max(0, Math.round(t[5] * 1e9) / 1e9);
    items.push(item);
  }
  state.dirty = [...dirty];
  if (meter) meter.left = Math.max(0, left);
  return items;
}

// Read complete lines from f.offset, at most `left` bytes. A line longer than a whole pass's budget can
// never complete, so it is skipped (f.skip: drop bytes up to the next newline). Whether a line is that long
// shows only in a read of a whole budget: when what the pass had left held no line end, f.long lets this
// file's next read take a whole budget whatever is left then. A trailing partial line (the agent
// mid-write) is left for the next pass. behind: the budget cut this read short.
function readNew(file, f, size, left, budget, onLine) {
  const offset = f.offset;
  const want = Math.min(size - f.offset, f.long ? budget : left);
  delete f.long;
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
    if (start > 0) f.offset += start;
    else if (n >= budget) { f.offset += n; f.skip = true; }
    else if (behind) f.long = true;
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

module.exports = { collectUsage, usageAgents, emptyState, keyOf, hourOf, PASS_BYTES, readNew, readerContext, inTurn, READERS };
