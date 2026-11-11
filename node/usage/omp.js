'use strict';
// omp sessions: ~/.omp/agent/sessions/<project>/<time>_<id>.jsonl, and beside it a folder of the same name
// with the session's advisors (__advisor.<name>.jsonl) and subagents (<Name>.jsonl, nested for theirs).
// Usage lines: `message` with message.usage (the file's role), `model_usage` (helper calls, by purpose).
const fs = require('node:fs');
const path = require('node:path');

// Finite, positive and at most 2^40: one absurd count would make its total one the server refuses for good.
const int = (x) => (Number.isFinite(x) && x > 0 && x <= 2 ** 40 ? Math.round(x) : 0);

// omp names a project's folder after its cwd relative to $HOME, '/' → '-': /home/u/agents/CIO → -agents-CIO,
// $HOME itself → -, /tmp/x → -tmp-x.
function projectDir(cwd, home) {
  const rel = cwd === home ? '' : cwd.startsWith(`${home}/`) ? cwd.slice(home.length) : cwd;
  return (rel || '/').replace(/\//g, '-');
}

function findById(root, id) {
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const d of dirs) {
    let names;
    try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
    const hit = names.find((n) => n.endsWith(`_${id}.jsonl`));
    if (hit) return path.join(root, d, hit);
  }
  return null;
}

function sideFiles(dir) {
  let names;
  try { names = fs.readdirSync(dir, { recursive: true }); } catch { return []; }
  return names.filter((n) => n.endsWith('.jsonl')).sort().map((n) => {
    const base = path.basename(n, '.jsonl');
    return base.startsWith('__advisor.')
      ? { path: path.join(dir, n), role: 'advisor', name: base.slice('__advisor.'.length) }
      : { path: path.join(dir, n), role: 'subagent', name: base };
  });
}

// agent: {session, cwd}. The session ref is the file path (omp's herdr integration), else an id; with none,
// the newest session in the agent's project folder.
function locate(agent, ctx) {
  const root = path.join(ctx.home, '.omp/agent/sessions');
  const ref = agent.session;
  const main = ref && path.isAbsolute(ref) ? ref
    : ref ? ctx.cached(`omp ${root} ${ref}`, () => findById(root, ref))
      : agent.cwd ? ctx.newestJsonl(path.join(root, projectDir(agent.cwd, ctx.home))) : null;
  if (!main) return null;
  const side = !ctx.mainOnly && main.endsWith('.jsonl') ? sideFiles(main.slice(0, -'.jsonl'.length)) : [];
  return { session: ref || main, files: [{ path: main, role: 'main', name: null }, ...side] };
}

function entry(at, role, name, model, u) {
  return {
    at, role, name, model: model ?? null,
    v: [u.input, u.output, u.cacheRead, u.cacheWrite, u.reasoningTokens].map(int),
    cost: typeof u.cost?.total === 'number' ? u.cost.total : undefined,
  };
}

function line(obj, file) {
  if (obj.type === 'message' && obj.message?.usage) return [entry(obj.timestamp, file.role, file.name, obj.message.model, obj.message.usage)];
  if (obj.type === 'model_usage' && obj.usage) return [entry(obj.timestamp, 'helper', obj.purpose ?? null, obj.model, obj.usage)];
  return [];
}

module.exports = { locate, line, projectDir };
