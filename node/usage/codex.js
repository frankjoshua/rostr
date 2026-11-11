'use strict';
// Codex rollouts: $CODEX_HOME (else ~/.codex)/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl; the first
// line is session_meta with the session's cwd. Usage: `event_msg` token_count lines carry the session's
// CUMULATIVE total_token_usage, so each line counts the change since the previous one (a counter that goes
// down has restarted: its value is all new); the model is the latest turn_context's.
const fs = require('node:fs');
const path = require('node:path');

const MAX = 2 ** 40; // no count is larger; one that is would make its total one the server refuses for good
const int = (x) => (Number.isFinite(x) && x > 0 ? Math.round(x) : 0);

function rollouts(dir) {
  let names;
  try { names = fs.readdirSync(dir, { recursive: true }); } catch { return []; }
  return names.filter((n) => /^rollout-.*\.jsonl$/.test(path.basename(n))).map((n) => path.join(dir, n));
}

function meta(file, ctx) {
  return ctx.cached(`codex-meta ${file}`, () => {
    try {
      const first = JSON.parse(ctx.firstLine(file));
      return first.type === 'session_meta' ? { cwd: first.payload?.cwd ?? null, id: first.payload?.id ?? null } : null;
    } catch { return null; }
  });
}

// agent: {session, cwd, env}. The session ref is the session id; with none, the newest rollout started in
// the agent's cwd.
function locate(agent, ctx) {
  const dir = path.join(agent.env.CODEX_HOME || path.join(ctx.home, '.codex'), 'sessions');
  const id = agent.session;
  if (id) {
    const file = ctx.cached(`codex ${dir} ${id}`, () => rollouts(dir).find((f) => f.endsWith(`-${id}.jsonl`)));
    return file ? { session: id, files: [{ path: file, role: 'main', name: null }] } : null;
  }
  if (!agent.cwd) return null;
  const newest = rollouts(dir).map((f) => {
    try { return { f, ms: fs.statSync(f).mtimeMs }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.ms - a.ms);
  for (const { f } of newest) {
    const m = meta(f, ctx);
    if (m?.cwd === agent.cwd) return { session: m.id || f, files: [{ path: f, role: 'main', name: null }] };
  }
  return null;
}

// x: this file's memory ({last: cumulative counts, model}), kept in usage.json.
function line(obj, file, x) {
  if (obj.type === 'turn_context' && typeof obj.payload?.model === 'string') { x.model = obj.payload.model; return []; }
  const t = obj.type === 'event_msg' && obj.payload?.type === 'token_count' ? obj.payload.info?.total_token_usage : null;
  if (!t) return [];
  const raw = [t.input_tokens, t.cached_input_tokens, t.cache_write_input_tokens, t.output_tokens, t.reasoning_output_tokens];
  if (raw.some((n) => n > MAX)) return []; // dropped whole: as a 0 it would read as a restarted counter and count the rest again
  const cur = raw.map(int);
  const last = x.last;
  const d = !last || cur.some((c, i) => c < last[i]) ? cur : cur.map((c, i) => c - last[i]);
  x.last = cur;
  // input_tokens includes the cached ones; report.usage's input is fresh input only
  return [{ at: obj.timestamp, role: 'main', name: null, model: x.model ?? null, v: [Math.max(0, d[0] - d[1]), d[3], d[1], d[2], d[4]] }];
}

module.exports = { locate, line };
