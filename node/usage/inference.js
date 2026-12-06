'use strict';
// Last-reported main-session metadata. Its cursor is independent of usage cursors: upgrading an idle
// node bootstraps metadata without replaying any token accounting. Only these safe projections persist.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanInference } = require('../../shared/inference');
const { READERS, readerContext, readNew, inTurn, PASS_BYTES } = require('./index');

const VERSION = 2;
const MAX_NODES = 256;
const PARTS = ['model', 'effort', 'selection'];
const ROOT = ['', -1, -1, -1];
const blank = () => ({ model: null, effort: null, selection: null });
const identity = (a) => JSON.stringify([a.instance_id, a.kind, a.session]);

// Bound agents with a reader. session: the instance's live session reference while it runs the agent's
// kind, else null: nothing is read or reported for it, and its cursor waits for that session to return.
function inferenceAgents(desired, bindings, observed) {
  const byId = new Map(observed.map((p) => [p.id, p]));
  return desired.filter((d) => bindings[d.id] && READERS[d.kind]).map((d) => {
    const p = byId.get(bindings[d.id].instance_id);
    const live = p?.kind === d.kind && typeof p.session_id === 'string' && p.session_id;
    return { agent_id: d.id, instance_id: bindings[d.id].instance_id, kind: d.kind, session: live || null, cwd: d.cwd || p?.cwd || null, env: d.env || {} };
  });
}

function reportedInference(agents, state) {
  const result = {};
  for (const a of agents) {
    const f = state.inference?.[a.agent_id];
    if (f?.identity !== identity(a) || !f.ready) continue;
    result[a.agent_id] = { instance_id: a.instance_id, kind: a.kind, session: a.session, inference: cleanInference(f.x.snapshot) };
  }
  return result;
}

const modelOf = (id, provider, source, at) => cleanInference({ model: { id, provider, source, reported_at: at } })?.model ?? null;
const effortOf = (configured, level, source, at) => cleanInference({ effort: { configured, level, source, reported_at: at } })?.effort ?? null;
const treeId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256;
const isTree = (o) => treeId(o.id) && (o.parentId === null || treeId(o.parentId)) && o.type !== 'session' && o.type !== 'title';
const mainSelection = (o) => o.type === 'model_change' && (o.role == null || o.role === 'default' || o.role === 'temporary');
const mainResponse = (o) => o.type === 'message' && o.message?.role === 'assistant' && o.isSidechain !== true;

function selectedModel(o) {
  const value = o.model;
  if (typeof value !== 'string') return null;
  const slash = value.indexOf('/');
  return modelOf(slash < 0 ? value : value.slice(slash + 1), slash < 0 ? null : value.slice(0, slash), 'omp-selection', o.timestamp);
}

function responseModel(o) {
  const timestamp = o.message.timestamp;
  const at = typeof timestamp === 'number' && Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15
    ? new Date(timestamp).toISOString() : o.timestamp;
  return modelOf(o.message.model, o.message.provider, 'omp-response', at);
}

function notOlder(response, selection) {
  const r = Date.parse(response?.reported_at), s = Date.parse(selection?.reported_at);
  return !Number.isFinite(r) || !Number.isFinite(s) || r >= s;
}

function ompSnapshot(o, prev) {
  const next = { ...prev };
  if (mainSelection(o)) next.model = next.selection = selectedModel(o);
  if (mainResponse(o)) {
    const model = responseModel(o);
    if (model && notOlder(model, next.selection)) next.model = model;
  }
  if (o.type === 'thinking_level_change') next.effort = effortOf(o.configured, o.thinkingLevel, 'omp-thinking', o.timestamp);
  return next;
}

// The cache of recent tree entries, kept in usage.json: x.nodes = [id, model, effort, selection] per
// entry, each an index into x.seen (-1: none), the observations those entries share; [id] alone is an
// entry whose parent was not in the cache. Most entries change nothing, so a whole snapshot per entry
// would be written out hundreds of times over.
const refTo = (x, value) => (!value ? -1 : x.seen.at(-1) === value ? x.seen.length - 1 : x.seen.push(value) - 1);
const snapshotAt = (x, node) => Object.fromEntries(PARTS.map((k, i) => [k, x.seen[node[i + 1]] ?? null]));

// Drop the observations no cached entry points at any more.
function pack(x) {
  const moved = new Map();
  const seen = [];
  for (const n of x.nodes) {
    for (let i = 1; i < n.length; i++) {
      if (n[i] < 0) continue;
      if (!moved.has(n[i])) moved.set(n[i], seen.push(x.seen[n[i]]) - 1);
      n[i] = moved.get(n[i]);
    }
  }
  x.seen = seen;
}

function remember(x, node) {
  // The persisted cache is deliberately bounded; old branch parents are recovered from the file, never
  // an unbounded per-message index.
  x.nodes.push(node);
  if (x.nodes.length > MAX_NODES) x.nodes.splice(0, x.nodes.length - MAX_NODES);
  if (x.seen.length > 4 * MAX_NODES) pack(x);
}

function ompLine(o, x, end) {
  if (!isTree(o)) return;
  const parent = o.parentId === null ? ROOT : x.nodes.findLast((n) => n[0] === o.parentId);
  const node = [o.id];
  let snapshot = null;
  if (parent?.length > 1) {
    const prev = snapshotAt(x, parent);
    snapshot = ompSnapshot(o, prev);
    PARTS.forEach((k, i) => node.push(snapshot[k] === prev[k] ? parent[i + 1] : refTo(x, snapshot[k])));
  }
  remember(x, node);
  // Out-of-band helper calls belong to their initiating branch, not necessarily the active leaf.
  if (o.type === 'model_usage') return;
  x.snapshot = snapshot;
  x.tip = o.id;
  x.tipEnd = end;
  x.recovery = null;
}

function nativeLine(o, kind, x) {
  // Claude Code writes an API error as an assistant line with model `<synthetic>`: no model answered.
  if (kind === 'claude' && o.type === 'assistant' && o.isSidechain !== true && o.message?.model !== '<synthetic>') {
    x.snapshot = {
      model: modelOf(o.message?.model, o.message?.provider, 'claude-response', o.timestamp),
      effort: effortOf(null, o.effort, 'claude-response', o.timestamp),
    };
  }
  if (kind === 'codex' && o.type === 'session_meta') {
    x.provider = modelOf(null, o.payload?.model_provider, 'codex-session', o.timestamp)?.provider ?? null;
    x.snapshot = { model: modelOf(null, x.provider, 'codex-session', o.timestamp), effort: null };
  }
  if (kind === 'codex' && o.type === 'turn_context') {
    const p = o.payload;
    x.snapshot = {
      model: modelOf(p?.model, p?.model_provider ?? x.provider, 'codex-turn', o.timestamp),
      effort: effortOf(null, p?.effort, 'codex-turn', o.timestamp),
    };
  }
}

function recoveryFor(x) {
  return { cursor: x.tipEnd, end: x.tipEnd, wanted: x.tip, leaf: x.tip, phase: 'selection', selection: null, selectionId: null, response: null, effort: null, effortSeen: false };
}

function finishAncestry(r) {
  if (r.selectionId && r.response && !notOlder(r.response, r.selection)) {
    // A response appended after a selection can describe an earlier request. Rewalk only this rare
    // branch's suffix to find the latest response actually eligible under that explicit selection.
    r.phase = 'response'; r.cursor = r.end; r.wanted = r.leaf;
  } else {
    r.model = r.response ?? r.selection;
    r.done = true;
  }
}

function ancestor(o, r) {
  if (!isTree(o) || o.id !== r.wanted) return;
  if (r.phase === 'response') {
    const response = mainResponse(o) ? responseModel(o) : null;
    if (o.id === r.selectionId || (response && notOlder(response, r.selection))) {
      r.model = o.id === r.selectionId ? r.selection : response;
      r.done = true;
      return;
    }
  } else {
    if (!r.selectionId && mainSelection(o)) { r.selectionId = o.id; r.selection = selectedModel(o); }
    if (!r.selectionId && !r.response && mainResponse(o)) r.response = responseModel(o);
    if (!r.effortSeen && o.type === 'thinking_level_change') {
      r.effort = effortOf(o.configured, o.thinkingLevel, 'omp-thinking', o.timestamp);
      r.effortSeen = true;
    }
  }
  r.wanted = o.parentId;
  if (r.phase === 'selection' && (r.wanted === null || (r.selectionId && r.effortSeen))) finishAncestry(r);
  else if (r.wanted === null) { r.model = r.selection; r.done = true; }
}

// Read complete lines backwards without retaining transcript fragments between passes. Cursor always
// points at a line boundary except while discarding an oversized record. Parents precede children, so
// a single backwards walk follows only the chosen ancestry and skips every abandoned branch. As in
// readNew, r.long lets the next read take a whole budget when what the pass had left held no whole line.
function readBack(file, r, left, budget) {
  const want = Math.min(r.cursor, r.long ? budget : left);
  delete r.long;
  if (!want) return 0;
  const start = r.cursor - want;
  const buf = Buffer.allocUnsafe(want);
  const fd = fs.openSync(file, 'r');
  let n;
  try { n = fs.readSync(fd, buf, 0, want, start); } finally { fs.closeSync(fd); }
  if (n !== want) { r.failed = true; return n; }
  let end = n;
  if (r.dropping) {
    const nl = buf.lastIndexOf(10);
    if (nl < 0) { r.cursor = start; if (!start) r.failed = true; return n; }
    r.dropping = false;
    end = nl + 1;
    r.cursor = start + end;
  }
  let complete = false;
  while (end > 0 && !r.done && !r.failed) {
    const contentEnd = buf[end - 1] === 10 ? end - 1 : end;
    // lastIndexOf counts a negative position from the end: a read that starts on a newline must not ask
    const nl = contentEnd > 0 ? buf.lastIndexOf(10, contentEnd - 1) : -1;
    if (nl < 0 && start > 0) {
      if (!complete && end >= budget) { r.cursor = start; r.dropping = true; }
      else if (!complete && want < budget) r.long = true;
      break;
    }
    const begin = nl + 1;
    let o;
    try { o = JSON.parse(buf.toString('utf8', begin, contentEnd)); } catch { /* malformed, never evidence */ }
    r.cursor = start + begin;
    complete = true;
    const phase = r.phase;
    if (o) ancestor(o, r);
    if (r.phase !== phase) return n;
    end = begin;
  }
  if (!r.cursor && !r.done) r.failed = true;
  return n;
}

function sideSession(file) {
  if (path.basename(file).startsWith('__advisor.')) return true;
  for (let dir = path.dirname(file); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (fs.existsSync(`${dir}.jsonl`)) return true;
  }
  return false;
}

// Version 1 cached a whole snapshot per entry ([id, snapshot|null]). Converted where it lies, so the
// cursor and the cache carry over and nothing is read again. False: a version this code cannot read.
function current(f) {
  if (f.version === 1) {
    const x = f.x, at = new Map();
    x.seen = [];
    const ref = (value) => {
      if (!value) return -1;
      const text = JSON.stringify(value);
      if (!at.has(text)) at.set(text, x.seen.push(value) - 1);
      return at.get(text);
    };
    x.nodes = x.nodes.map(([id, snapshot]) => (snapshot ? [id, ...PARTS.map((k) => ref(snapshot[k]))] : [id]));
    f.version = VERSION;
  }
  return f.version === VERSION;
}

// One pass. agents: inferenceAgents(); state: usage.json (mutated, under `inference`). State goes when
// its agent left the list or shows another instance, kind or session; a pass in which the agent has no live
// session only waits.
function collectInference(agents, state, { home = os.homedir(), now = Date.now(), budget = PASS_BYTES, meter = null, log = () => {} } = {}) {
  const ctx = { ...readerContext(home, now), mainOnly: true };
  state.inference ??= {};
  const listed = new Set(agents.map((a) => a.agent_id));
  for (const id of Object.keys(state.inference)) if (!listed.has(id)) delete state.inference[id];
  let left = Math.min(budget, meter?.left ?? budget);
  const order = inTurn(agents, state);
  for (const [i, a] of order.entries()) {
    const had = left > 0;
    let f = state.inference[a.agent_id];
    if (f) f.ready = false;
    try {
      if (!a.session || !READERS[a.kind]) continue;
      if (f && (f.identity !== identity(a) || !current(f))) { delete state.inference[a.agent_id]; f = null; }
      const main = READERS[a.kind].locate(a, ctx)?.files.find((file) => file.role === 'main');
      if (!main || (a.kind === 'omp' && sideSession(main.path))) continue;
      const st = fs.statSync(main.path, { throwIfNoEntry: false });
      if (!st?.isFile()) continue; // a referenced file that is not there (yet) is unknown, not an error
      if (!f || f.path !== main.path || f.ino !== st.ino || st.size < f.offset) {
        f = state.inference[a.agent_id] = { version: VERSION, identity: identity(a), path: main.path, ino: st.ino, offset: 0, skip: false, ready: false, x: { nodes: [], seen: [], snapshot: blank() } };
      }
      // Up to date when every complete line is read: a last line still being written changes nothing yet.
      let upToDate = f.offset === st.size;
      if (!upToDate && left > 0) {
        const r = readNew(main.path, f, st.size, left, budget, (text, offset) => {
          let o;
          try { o = JSON.parse(text); } catch { return; }
          if (!o || typeof o !== 'object' || Array.isArray(o)) return;
          if (a.kind === 'omp') ompLine(o, f.x, offset + Buffer.byteLength(text) + 1);
          else nativeLine(o, a.kind, f.x);
        });
        left -= r.bytes;
        upToDate = !r.behind;
        // A skipped record might itself have changed the active branch. Never label old context as
        // current until a subsequent known tree entry (or a recoverable ancestry) supplies evidence.
        if (f.skip) { f.x.snapshot = null; f.x.tip = null; f.x.recovery = null; }
        pack(f.x);
      }
      if (!upToDate || f.skip) continue;
      if (a.kind === 'omp' && !f.x.snapshot && f.x.tip) {
        const r = f.x.recovery ??= recoveryFor(f.x);
        if (!r.failed && left > 0) left -= readBack(main.path, r, left, budget);
        if (r.done) {
          f.x.snapshot = { model: r.model ?? null, effort: r.effort, selection: r.selection };
          remember(f.x, [f.x.tip, ...PARTS.map((k) => refTo(f.x, f.x.snapshot[k]))]);
          f.x.recovery = null;
        }
      }
      f.ready = f.x.snapshot !== null;
    } catch (e) {
      if (f) f.ready = false;
      log(`inference: ${a.kind} agent ${a.agent_id}: ${e.message}`);
    } finally {
      if (had && left <= 0) state.start = order[(i + 1) % order.length].agent_id;
    }
  }
  if (meter) meter.left = Math.max(0, left);
  return reportedInference(agents, state);
}

module.exports = { collectInference, inferenceAgents, reportedInference, MAX_NODES };
