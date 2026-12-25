'use strict';
// Codex: its app server's account/read and account/rateLimits/read. CODEX_HOME picks the login.
const { conversation } = require('./run');
const { obj, str, num, iso, windowName, title } = require('./values');

const MINUTE = 60_000;
const planName = (v) => (str(v) ? title(str(v).replace(/^self_serve_/, '').replace(/prolite/, 'pro_lite')) : null);

function parse(who, limits) {
  const account = obj(who.account);
  if (!who.account) return [{ provider: 'openai-codex', state: who.requiresOpenaiAuth === false ? 'unavailable' : 'signed_out' }];
  const all = obj(obj(limits).rateLimitsByLimitId).codex ?? obj(limits).rateLimits;
  const windows = ['primary', 'secondary'].flatMap((id) => {
    const w = obj(obj(all)[id]), used = num(w.usedPercent), minutes = num(w.windowDurationMins);
    if (used === null) return [];
    const ms = minutes && minutes * MINUTE;
    return [{ id, label: windowName(ms) ?? title(id), used_percent: used, duration_ms: ms, resets_at: iso(num(w.resetsAt) * 1000 || null) }];
  });
  // What an organisation lets one member spend: with it gone Codex refuses, whatever the windows say.
  const own = obj(obj(all).individualLimit), cap = num(own.limit), left = num(own.remainingPercent);
  const spent = cap && num(own.used) !== null ? (num(own.used) / cap) * 100 : left === null ? null : 100 - left;
  if (spent !== null) windows.push({ id: 'individual', label: 'Monthly credits', used_percent: spent, resets_at: iso(num(own.resetsAt) * 1000 || null) });
  return [{
    provider: 'openai-codex', email: account.email, workspace: obj(who.workspaceRouting).chatgptAccountId, plan: planName(account.planType),
    state: windows.length ? 'ok' : 'unavailable', resets: num(obj(obj(limits).rateLimitResetCredits).availableCount), windows,
  }];
}

const read = ({ argv, ...o }) => conversation([...argv, 'app-server'], o, async (ask, tell) => {
  const call = async (id, method, params) => {
    const answer = await ask({ id, method, params }, (m) => m.id === id && !m.method);
    if (answer.error) throw new Error(`${method} was refused (${answer.error.code})`);
    return obj(answer.result);
  };
  await call(1, 'initialize', { clientInfo: { name: 'rostr', title: 'rostr', version: '1' } });
  tell({ method: 'initialized' });
  const who = await call(2, 'account/read', {});
  return parse(who, who.account?.type === 'chatgpt' ? await call(3, 'account/rateLimits/read') : null); // an API key has none
});

module.exports = { provider: 'openai-codex', command: ['codex'], read, parse };
