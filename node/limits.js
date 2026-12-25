'use strict';
// The usage limits of the provider accounts signed in on this computer (node.toml [limits]): a command prints them
// as `omp usage --json` does, and every report carries what it last said. What leaves this computer is an opaque
// id, a masked email, the plan and the figures: never an account id, an organisation or why a sign-in ended.
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');

const EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 1 << 20;
const MAX_REASON = 200;

const run = promisify(execFile);
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const iso = (ms) => (isAmount(ms) && ms <= 8.64e15 ? new Date(ms).toISOString() : null); // the last time a Date holds
const key = (v) => str(v)?.toLowerCase() ?? null;

function maskEmail(email) {
  const s = str(email), at = s ? s.lastIndexOf('@') : -1;
  return at > 0 && at < s.length - 1 ? `${[...s][0]}…${s.slice(at)}` : null;
}

// The same on every computer. The email is part of it: members of one team workspace share its account and
// organisation ids and have limits of their own. An account that names none of the three (an API key) cannot be
// recognised elsewhere, so it is this node's own.
function accountId(provider, who, nodeId) {
  const known = [key(who.accountId), key(who.orgId), key(who.email)];
  const parts = known.some(Boolean) ? known : ['node', nodeId, who.credentialId ?? null];
  return createHash('sha256').update(JSON.stringify([provider, ...parts])).digest('hex').slice(0, 32);
}

// One account under two credentials: they share an account id or an email, and nothing both name differs (an older
// credential may lack the organisation).
function sameAccount(a, b) {
  const pairs = ['accountId', 'email', 'orgId'].map((k) => [key(a[k]), key(b[k])]);
  return a.provider === b.provider && pairs.every(([x, y]) => !x || !y || x === y)
    && pairs.slice(0, 2).some(([x, y]) => x && x === y);
}

function limitWindow(limit) {
  const amount = isObject(limit.amount) ? limit.amount : {};
  const fraction = isAmount(amount.usedFraction) ? amount.usedFraction
    : isAmount(amount.used) && isAmount(amount.limit) && amount.limit > 0 ? amount.used / amount.limit : null;
  const id = str(limit.id);
  if (!id || fraction === null) return null;
  const w = isObject(limit.window) ? limit.window : {};
  return {
    id, label: str(limit.label) ?? str(w.label) ?? id, tier: str(limit.scope?.tier),
    used_percent: Math.round(fraction * 10_000) / 100, // 0.07 is 7, not 7.000000000000001
    duration_ms: isAmount(w.durationMs) ? Math.round(w.durationMs) : null, resets_at: iso(w.resetsAt),
  };
}

// The command's parsed output → report.limits. Throws when it is not a usage report at all; a malformed entry in one
// is skipped.
function parseLimits(output, { nodeId, now = Date.now() }) {
  if (!isObject(output) || !Array.isArray(output.reports)) throw new Error('its output has no usage reports');
  const readAt = iso(output.generatedAt) ?? new Date(now).toISOString();
  const reports = list(output.reports).map((r) => ({ ...r, who: { ...(isObject(r.metadata) && r.metadata), provider: str(r.provider) } }));
  const silent = list(output.accountsWithoutUsage);
  const working = [...reports.map((r) => r.who), ...silent];
  const account = (who, state, fields = {}) => ({
    id: accountId(str(who.provider), who, nodeId), provider: str(who.provider), label: maskEmail(who.email), plan: null, state,
    observed_at: readAt, resets_available: null, windows: [], ...fields,
  });
  const all = [
    ...reports.map((r) => {
      const windows = list(r.limits).map(limitWindow).filter(Boolean);
      const resets = r.resetCredits?.availableCount;
      return account(r.who, windows.length ? 'ok' : 'unavailable', {
        plan: str(r.who.planType) ?? str(r.who.subscriptionPlan) ?? str(r.who.plan), // the name depends on the provider
        observed_at: iso(r.fetchedAt) ?? readAt, resets_available: Number.isSafeInteger(resets) && resets >= 0 ? resets : null, windows,
      });
    }),
    ...silent.map((who) => account(who, 'unavailable')),
    ...list(output.disabledCredentials).filter((who) => !working.some((w) => sameAccount(w, who))).map((who) => account(who, 'signed_out')),
  ].filter((a) => a.provider);
  // Two credentials of one account are one entry, with figures when either has them.
  const byId = new Map();
  for (const a of [...all.filter((x) => x.state === 'ok'), ...all]) if (!byId.has(a.id)) byId.set(a.id, a);
  return [...byId.values()];
}

// Why a run failed, in one line that is the same each time it fails that way. Never its output: that names accounts.
function reasonOf(e, timeoutMs) {
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return `it printed more than ${MAX_OUTPUT} bytes`;
  if (e.killed) return `no answer in ${timeoutMs / 1000} s`;
  if (typeof e.code === 'number') return `it exited with ${e.code}${e.stderr?.trim() ? `: ${e.stderr.trim().split('\n')[0]}` : ''}`.slice(0, MAX_REASON);
  return e.message.slice(0, MAX_REASON);
}

// Runs the command now and every five minutes, one at a time, beside the passes: nothing waits for it. onFresh() after
// each good run; current() is the last good value, undefined before the first. A failure keeps that value and is
// logged when it starts or changes.
function watchLimits({ argv: [file, ...args], nodeId, onFresh, log, everyMs = EVERY_MS, timeoutMs = TIMEOUT_MS }) {
  let running = false, latest, failure = null;
  async function refresh() {
    if (running) return;
    running = true;
    try {
      const started = run(file, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT });
      started.child.stdin?.on('error', () => {}).end(); // nothing to read: a command that asks something ends
      const { stdout } = await started;
      let output;
      try { output = JSON.parse(stdout); } catch { throw new Error('its output is not JSON'); }
      latest = parseLimits(output, { nodeId });
      if (failure) log('[limits] works again');
      failure = null;
      onFresh();
    } catch (e) {
      const reason = reasonOf(e, timeoutMs);
      if (reason !== failure) log(`[limits] ${file}: ${reason}`);
      failure = reason;
    } finally {
      running = false;
    }
  }
  const timer = setInterval(refresh, everyMs);
  refresh();
  return { current: () => latest, stop: () => clearInterval(timer) };
}

module.exports = { parseLimits, watchLimits, maskEmail };
