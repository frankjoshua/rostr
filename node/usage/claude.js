'use strict';
// Claude Code transcripts: <config dir>/projects/<project>/<session id>.jsonl, and the session's subagents
// in <project>/<session id>/subagents/agent-<id>.jsonl (their type in agent-<id>.meta.json). The config
// dir is the profile's CLAUDE_CONFIG_DIR, else ~/.claude. Usage lines: `assistant` with message.usage.
// One API response is written as several lines (one per content block) with the same message.id and a
// growing output count: each message.id counts once, at its latest values.
const fs = require('node:fs');
const path = require('node:path');

const RECENT = 32; // a response's lines are adjacent; remember a few ids in case a pass ends between them
// Finite, positive and at most 2^40: one absurd count would make its total one the server refuses for good.
const int = (x) => (Number.isFinite(x) && x > 0 && x <= 2 ** 40 ? Math.round(x) : 0);

// Claude Code names a project's folder after its cwd with '/', '_' and '.' → '-'.
const projectDir = (cwd) => cwd.replace(/[/_.]/g, '-');

function findById(projects, id) {
  let dirs;
  try { dirs = fs.readdirSync(projects); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(projects, d, `${id}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function subagentName(file, ctx) {
  return ctx.cached(`claude-meta ${file}`, () => {
    try {
      const meta = JSON.parse(fs.readFileSync(`${file.slice(0, -'.jsonl'.length)}.meta.json`, 'utf8'));
      return meta.agentType || meta.name || null;
    } catch { return null; }
  });
}

// agent: {session, cwd, env}. The session ref is the session id; with none, the newest transcript in the
// agent's project folder.
function locate(agent, ctx) {
  const projects = path.join(agent.env.CLAUDE_CONFIG_DIR || path.join(ctx.home, '.claude'), 'projects');
  let id = agent.session;
  const main = id ? ctx.cached(`claude ${projects} ${id}`, () => findById(projects, id))
    : agent.cwd ? ctx.newestJsonl(path.join(projects, projectDir(agent.cwd))) : null;
  if (!main) return null;
  id ||= path.basename(main, '.jsonl');
  if (ctx.mainOnly) return { session: id, files: [{ path: main, role: 'main', name: null }] };
  const dir = path.join(path.dirname(main), id, 'subagents');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort(); } catch { /* none */ }
  const subs = names.map((n) => {
    const file = path.join(dir, n);
    return { path: file, role: 'subagent', name: subagentName(file, ctx) };
  });
  return { session: id, files: [{ path: main, role: 'main', name: null }, ...subs] };
}

// x: this file's memory ({recent: {message id: counted entry}}), kept in usage.json.
function line(obj, file, x) {
  const m = obj.type === 'assistant' ? obj.message : null;
  const u = m?.usage;
  if (!u) return [];
  const v = [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens_details?.thinking_tokens].map(int);
  const sub = file.role === 'subagent' || obj.isSidechain === true;
  const e = { at: obj.timestamp, role: sub ? 'subagent' : 'main', name: file.role === 'subagent' ? file.name : null, model: m.model ?? null, v };
  if (typeof m.id !== 'string') return [e];
  x.recent ??= {};
  const prev = x.recent[m.id];
  if (prev) { // the same response again: count only what changed, under its first line's key
    const d = v.map((n, i) => n - prev.v[i]);
    prev.v = v;
    return [{ ...prev, v: d }];
  }
  x.recent[m.id] = e;
  const ids = Object.keys(x.recent);
  if (ids.length > RECENT) delete x.recent[ids[0]];
  return [e];
}

// The transcript was not written to for an hour: no line of a remembered response can still follow, and
// finished subagent transcripts (found again every pass) would otherwise keep their ids for good.
function idle(x) { delete x.recent; }

module.exports = { locate, line, idle, projectDir };
