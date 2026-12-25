'use strict';
// Cursor: its CLI prints no usage, so this makes the request its own /usage screen makes, with the CLI's login. The
// login is only read, never refreshed (that could sign the CLI out), and goes to Cursor alone.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { output } = require('./run');
const { obj, str, num, iso } = require('./values');

const API = 'https://api2.cursor.sh/aiserver.v1.DashboardService/';
const PARTS = { totalPercentUsed: 'Included', autoPercentUsed: 'Auto', apiPercentUsed: 'API' };

function authFile(env, platform = process.platform) {
  return platform === 'darwin' ? path.join(os.homedir(), '.cursor/auth.json')
    : path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'cursor/auth.json');
}

async function login(env, timeoutMs) {
  if (str(env.CURSOR_AUTH_TOKEN)) return str(env.CURSOR_AUTH_TOKEN);
  if (process.platform === 'darwin') {
    const kept = await output(['/usr/bin/security', 'find-generic-password', '-a', 'cursor-user', '-s', 'cursor-access-token', '-w'], { env, timeoutMs }).catch(() => '');
    if (kept.trim()) return kept.trim();
  }
  try { return str(JSON.parse(await fs.readFile(authFile(env), 'utf8')).accessToken); } catch { return null; }
}

// Who a login is for: the subject of its token.
function subject(token) {
  try { return str(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub); } catch { return null; }
}

function parse(token, usage, plan) {
  const used = obj(usage.planUsage), start = num(usage.billingCycleStart), end = num(usage.billingCycleEnd);
  // A plan that includes nothing answers 0%: that is 0% of nothing, not an unused allowance.
  const windows = !num(used.limit) ? [] : Object.entries(PARTS).flatMap(([id, label]) => {
    const percent = num(used[id]) ?? (id === 'totalPercentUsed' ? (num(used.includedSpend) ?? 0) / num(used.limit) * 100 : null);
    return percent === null ? [] : [{ id, label, used_percent: percent, duration_ms: start && end > start ? end - start : null, resets_at: iso(end || null) }];
  });
  return [{ provider: 'cursor', workspace: subject(token), plan: str(obj(plan.planInfo).planName), state: windows.length ? 'ok' : 'unavailable', windows }];
}

async function read({ env: own, timeoutMs }) {
  const env = { ...process.env, ...own };
  const token = await login(env, timeoutMs);
  if (!token) return [{ provider: 'cursor', state: 'signed_out' }];
  const call = async (method) => {
    const res = await fetch(API + method, { method: 'POST', body: '{}', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'connect-protocol-version': '1' } });
    if (res.ok) return obj(await res.json());
    await res.body?.cancel();
    throw Object.assign(new Error(`Cursor answered ${res.status}`), { status: res.status });
  };
  try {
    const [usage, plan] = await Promise.all([call('GetCurrentPeriodUsage'), call('GetPlanInfo').catch(() => ({}))]);
    return parse(token, usage, plan);
  } catch (e) {
    if (e.status === 401) return [{ provider: 'cursor', workspace: subject(token), state: 'signed_out' }];
    throw e;
  }
}

module.exports = { provider: 'cursor', command: null, read, parse, authFile };
