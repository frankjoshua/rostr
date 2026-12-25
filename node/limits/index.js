'use strict';
// The usage limits of the provider accounts signed in on this computer (node.toml [[limits]]): one reader per tool
// that knows them, each with its own way of asking. A reader answers accounts as
//   {provider, email, workspace, credential, plan, state, observed_at, resets, windows}   (all but provider and state may be missing)
// and this file makes the report of them. What leaves this computer is an opaque id, a masked email, the plan and the
// figures: never an email, an account or organisation id, or why a sign-in ended.
const { createHash } = require('node:crypto');
const { MAX_OUTPUT } = require('./run');
const { str, isAmount } = require('./values');

const READERS = { codex: require('./codex'), claude: require('./claude'), antigravity: require('./antigravity'), cursor: require('./cursor'), omp: require('./omp') };
const EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 60_000;
const MAX_REASON = 200;

const key = (v) => str(v)?.toLowerCase() ?? null;

function maskEmail(email) {
  const s = str(email), at = s ? s.lastIndexOf('@') : -1;
  return at > 0 && at < s.length - 1 ? `${[...s][0]}…${s.slice(at)}` : null;
}

// Members of one of these providers' team workspaces each have limits of their own, and one person can be in several.
// Elsewhere the email alone is the account: the tools do not agree on what else they tell of it.
const PER_WORKSPACE = new Set(['anthropic', 'openai-codex']);

// The same on every computer and from every tool. An account that names nothing (an API key, a sign-in that is gone)
// cannot be recognised elsewhere, so it is this node's and this reader's own.
function accountId(a, nodeId) {
  const email = key(a.email), workspace = email && !PER_WORKSPACE.has(a.provider) ? null : key(a.workspace);
  const known = email || workspace ? [workspace, email] : ['node', nodeId, a.source, a.credential ?? null];
  return createHash('sha256').update(JSON.stringify([a.provider, ...known])).digest('hex').slice(0, 32);
}

// A sign-in that ended and one that works, of one account: nothing both name differs (an old one may lack the workspace).
function sameAccount(a, b) {
  const pairs = ['email', 'workspace'].map((k) => [key(a[k]), key(b[k])]);
  return a.provider === b.provider && pairs.every(([x, y]) => !x || !y || x === y) && pairs.some(([x, y]) => x && x === y);
}

const percent = (n) => Math.round(n * 100) / 100; // 0.07 is 7, not 7.000000000000001
const limitWindow = (w) => ({ id: w.id, label: w.label, tier: w.tier ?? null, used_percent: percent(w.used_percent), duration_ms: isAmount(w.duration_ms) ? Math.round(w.duration_ms) : null, resets_at: w.resets_at ?? null });

// What the readers answered, in the order of the config → report.limits. An account several of them know is one entry
// with the figures of the first that has any; what that one does not tell (a plan, saved resets) the others fill in.
function reportOf(found, nodeId) {
  const accounts = found.filter((a) => str(a.provider));
  const working = accounts.filter((a) => a.state !== 'signed_out');
  const current = accounts.filter((a) => a.state !== 'signed_out' || !working.some((w) => sameAccount(w, a)));
  const byId = new Map();
  for (const a of [...current.filter((x) => x.state === 'ok'), ...current.filter((x) => x.state !== 'ok')]) {
    const id = accountId(a, nodeId), plan = str(a.plan), resets = Number.isSafeInteger(a.resets) && a.resets >= 0 ? a.resets : null;
    const known = byId.get(id);
    if (known) { known.plan ??= plan; known.resets_available ??= resets; continue; }
    byId.set(id, {
      id, provider: a.provider, label: maskEmail(a.email), plan, state: a.state, observed_at: a.observed_at, resets_available: resets,
      windows: a.state === 'ok' ? a.windows.map(limitWindow) : [],
    });
  }
  return [...byId.values()];
}

// Why a reader failed, in one line that is the same each time it fails that way. Never its output: that names accounts.
function reasonOf(e, timeoutMs) {
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return `it printed more than ${MAX_OUTPUT} bytes`;
  if (e.killed || e.name === 'TimeoutError') return `no answer in ${timeoutMs / 1000} s`;
  if (typeof e.code === 'number') return `it exited with ${e.code}`;
  return e.message.slice(0, MAX_REASON);
}

// Asks every source now and every five minutes, each on its own and one question at a time, beside the passes: nothing
// waits for them. current() is undefined until each has answered or failed once (a part of the list would take the rest
// off the server); from then on onFresh() follows every answer. A source that fails keeps its last accounts, or shows
// its provider as unavailable when it has none, and is logged when it starts failing or fails otherwise.
function watchLimits({ sources, nodeId, onFresh, log, everyMs = EVERY_MS, timeoutMs = TIMEOUT_MS }) {
  const states = sources.map((source, i) => ({ source, i, reader: READERS[source.read], running: false, accounts: null, answered: false, failure: null }));
  const ready = () => states.every((s) => s.accounts);
  async function refresh(s) {
    if (s.running) return;
    s.running = true;
    const name = [s.source.read, ...Object.values(s.source.env)].join(' ');
    const now = () => new Date().toISOString();
    try {
      const accounts = await s.reader.read({ argv: s.source.argv, env: s.source.env, timeoutMs });
      s.accounts = accounts.map((a) => ({ ...a, source: s.i, observed_at: a.observed_at ?? now() }));
      s.answered = true;
      if (s.failure) log(`[limits] ${name}: works again`);
      s.failure = null;
    } catch (e) {
      const reason = reasonOf(e, timeoutMs);
      if (reason !== s.failure) log(`[limits] ${name}: ${reason}`);
      s.failure = reason;
      if (!s.answered) s.accounts = s.reader.provider ? [{ provider: s.reader.provider, state: 'unavailable', source: s.i, observed_at: now() }] : [];
    } finally {
      s.running = false;
    }
    if (ready()) onFresh();
  }
  const all = () => { for (const s of states) refresh(s); };
  const timer = setInterval(all, everyMs);
  all();
  return { current: () => (ready() ? reportOf(states.flatMap((s) => s.accounts), nodeId) : undefined), stop: () => clearInterval(timer) };
}

module.exports = { watchLimits, reportOf, maskEmail, READERS };
