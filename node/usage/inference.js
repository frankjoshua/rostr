'use strict';
// Last-reported main-session metadata. Its cursor is independent of usage cursors: upgrading an idle
// node bootstraps metadata without replaying any token accounting. Only these safe projections persist.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanInference } = require('../../shared/inference');
const { READERS, readerContext, readNew, PASS_BYTES } = require('./index');

const VERSION = 1;
const MAX_NODES = 256;
const blank = () => ({ model: null, effort: null, selection: null });
const identity = (a) => JSON.stringify([a.pane_id, a.kind, a.session]);

function inferenceAgents(desired, bindings, observed) {
  const panes = new Map(observed.map((p) => [p.pane_id, p]));
  return desired.flatMap((d) => {
    const p = panes.get(bindings[d.id]?.pane_id);
    return READERS[d.kind] && p?.kind === d.kind && typeof p.session_id === 'string' && p.session_id
      ? [{ agent_id: d.id, pane_id: p.pane_id, kind: d.kind, session: p.session_id, cwd: d.cwd || p.cwd || null, env: d.env || {} }]
      : [];
  });
}

function reportedInference(agents, state) {
  const result = {};
  for (const a of agents) {
    const f = state.inference?.[a.agent_id];
    if (f?.identity !== identity(a) || !f.ready) continue;
    result[a.agent_id] = { pane_id: a.pane_id, kind: a.kind, session: a.session, inference: cleanInference(f.x.snapshot) };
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

function remember(x, id, snapshot) {
  // Snapshot objects share their observations in memory. The persisted cache is deliberately bounded;
  // old branch parents are recovered from the file, never an unbounded per-message index.
  x.nodes.push([id, snapshot]);
  if (x.nodes.length > MAX_NODES) x.nodes.splice(0, x.nodes.length - MAX_NODES);
}

function ompLine(o, x, end) {
  if (!isTree(o)) return;
  const parent = o.parentId === null ? blank() : x.nodes.findLast((n) => n[0] === o.parentId)?.[1] ?? null;
  const snapshot = parent ? ompSnapshot(o, parent) : null;
  remember(x, o.id, snapshot);
  // Out-of-band helper calls belong to their initiating branch, not necessarily the active leaf.
  if (o.type === 'model_usage') return;
  x.snapshot = snapshot;
  x.tip = o.id;
  x.tipEnd = end;
  x.recovery = null;
}

function nativeLine(o, kind, x) {
  if (kind === 'claude' && o.type === 'assistant' && o.isSidechain !== true) {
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
// a single backwards walk follows only the chosen ancestry and skips every abandoned branch.
function readBack(file, r, left, budget) {
  const want = Math.min(r.cursor, left);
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
    const nl = buf.lastIndexOf(10, contentEnd - 1);
    if (nl < 0 && start > 0) {
      if (!complete && want >= budget) { r.cursor = start; r.dropping = true; }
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

function collectInference(agents, state, { home = os.homedir(), budget = PASS_BYTES, meter = null, log = () => {} } = {}) {
  const ctx = { ...readerContext(home), mainOnly: true };
  state.inference ??= {};
  const active = new Set(agents.map((a) => a.agent_id));
  for (const id of Object.keys(state.inference)) if (!active.has(id)) delete state.inference[id];
  let left = Math.min(budget, meter?.left ?? budget);
  for (const a of agents) {
    let f = state.inference[a.agent_id];
    if (f && (f.version !== VERSION || f.identity !== identity(a))) { delete state.inference[a.agent_id]; f = null; }
    if (f) f.ready = false;
    try {
      if (!a.session || !READERS[a.kind]) continue;
      const main = READERS[a.kind].locate(a, ctx)?.files.find((file) => file.role === 'main');
      if (!main || (a.kind === 'omp' && sideSession(main.path))) continue;
      const st = fs.statSync(main.path);
      if (!st.isFile()) continue;
      if (!f || f.path !== main.path || f.ino !== st.ino || st.size < f.offset) {
        f = state.inference[a.agent_id] = { version: VERSION, identity: identity(a), path: main.path, ino: st.ino, offset: 0, skip: false, ready: false, x: { nodes: [], snapshot: blank() } };
      }
      if (f.offset < st.size && left > 0) {
        const r = readNew(main.path, f, st.size, left, budget, (text, offset) => {
          let o;
          try { o = JSON.parse(text); } catch { return; }
          if (!o || typeof o !== 'object' || Array.isArray(o)) return;
          if (a.kind === 'omp') ompLine(o, f.x, offset + Buffer.byteLength(text) + 1);
          else nativeLine(o, a.kind, f.x);
        });
        left -= r.bytes;
        // A skipped record might itself have changed the active branch. Never label old context as
        // current until a subsequent known tree entry (or a recoverable ancestry) supplies evidence.
        if (f.skip) { f.x.snapshot = null; f.x.tip = null; f.x.recovery = null; }
      }
      if (f.offset !== st.size || f.skip) continue;
      if (a.kind === 'omp' && !f.x.snapshot && f.x.tip) {
        const r = f.x.recovery ??= recoveryFor(f.x);
        if (!r.failed && left > 0) left -= readBack(main.path, r, left, budget);
        if (r.done) {
          f.x.snapshot = { model: r.model ?? null, effort: r.effort, selection: r.selection };
          remember(f.x, f.x.tip, f.x.snapshot);
          f.x.recovery = null;
        }
      }
      f.ready = f.x.snapshot !== null;
    } catch (e) {
      if (f) f.ready = false;
      log(`inference: ${a.kind} agent ${a.agent_id}: ${e.message}`);
    }
  }
  if (meter) meter.left = left;
  return reportedInference(agents, state);
}

module.exports = { collectInference, inferenceAgents, reportedInference, MAX_NODES };
