// What each tool answers, as seen from codex-cli 0.179, Claude Code 2.1.355, agy 1.6 and omp 19.8; Cursor's answer is
// from descriptions of it, not from an account of ours.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { READERS } = require('./index');

const HOUR = 3_600_000, DAY = 24 * HOUR;
const T = Date.parse('2026-12-20T10:00:00Z');
const brief = (a) => a.windows.map((w) => [w.label, w.tier ?? null, Math.round(w.used_percent * 100) / 100, w.duration_ms ?? null, w.resets_at ?? null]);

function tool(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tool.js');
  fs.writeFileSync(file, body);
  return { dir, argv: [process.execPath, file], timeoutMs: 8_000 };
}
// A tool that answers each line it reads with what `answer` (an expression over m) gives.
const talker = (t, answer) => tool(t, `console.log('a banner');
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l), a = ${answer}; if (a) console.log(JSON.stringify(a)); });`);

test('codex: the conversation, both windows, the member\'s own credits, the workspace', async (t) => {
  const answers = {
    initialize: {},
    'account/read': { account: { type: 'chatgpt', email: 'jane@example.com', planType: 'self_serve_business_prolite' }, requiresOpenaiAuth: true, workspaceRouting: { chatgptAccountId: 'ws-1' } },
    'account/rateLimits/read': { rateLimits: {}, rateLimitResetCredits: { availableCount: 1 }, rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: T / 1000 }, secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: null },
      individualLimit: { limit: '5000', used: '2500', remainingPercent: 50, resetsAt: T / 1000 } } } },
  };
  const [a] = await READERS.codex.read({ ...talker(t, `m.id && { id: m.id, result: (${JSON.stringify(answers)})[m.method] }`), env: {} });
  assert.deepEqual([a.email, a.workspace, a.plan, a.state, a.resets], ['jane@example.com', 'ws-1', 'Business Pro Lite', 'ok', 1]);
  assert.deepEqual(brief(a), [['5 hour', null, 40, 5 * HOUR, '2026-12-20T10:00:00.000Z'], ['7 day', null, 5, 7 * DAY, null], ['Monthly credits', null, 50, null, '2026-12-20T10:00:00.000Z']]);
  await assert.rejects(READERS.codex.read({ ...talker(t, "m.id && { id: m.id, error: { code: -32600, message: 'jane@example.com' } }"), env: {} }), /^Error: initialize was refused \(-32600\)$/);
  await assert.rejects(READERS.codex.read({ ...tool(t, 'process.exit(2);'), env: {} }), /it exited with 2/);
});

test('codex: no login is signed_out; an API key has no limits', () => {
  const states = (who) => READERS.codex.parse(who, null).map((a) => a.state);
  assert.deepEqual(states({ account: null, requiresOpenaiAuth: true }), ['signed_out']);
  assert.deepEqual(states({ account: { type: 'apiKey' }, requiresOpenaiAuth: true }), ['unavailable']);
  assert.deepEqual(states({ account: null, requiresOpenaiAuth: false }), ['unavailable']);
});

test('claude: the conversation, its windows by model, extra usage when it is on, the organisation from the login file', async (t) => {
  const account = { email: 'jane@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' };
  const usage = { rate_limits_available: true, rate_limits: { five_hour: null, seven_day: { utilization: 9, utilization_precise: 8.8, resets_at: '2026-12-27T03:00:00+00:00' },
    model_scoped: [{ display_name: 'Fable', utilization: 3, resets_at: null }], extra_usage: { is_enabled: true, utilization: 48.5 } } };
  const o = talker(t, `{ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: m.request.subtype === 'initialize' ? ${JSON.stringify({ account })} : ${JSON.stringify(usage)} } }`);
  const env = { CLAUDE_CONFIG_DIR: o.dir };
  const login = (emailAddress) => fs.writeFileSync(path.join(o.dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress, organizationUuid: 'org-1' } }));
  login('Jane@example.com');
  const [a] = await READERS.claude.read({ ...o, env });
  assert.deepEqual([a.email, a.workspace, a.plan, a.state], ['jane@example.com', 'org-1', 'Max', 'ok']);
  assert.deepEqual(brief(a), [['7 day', null, 8.8, 7 * DAY, '2026-12-27T03:00:00.000Z'], ['7 day', 'Fable', 3, 7 * DAY, null], ['Extra usage', null, 48.5, null, null]]);
  login('bob@example.com'); // left by an earlier login
  assert.equal((await READERS.claude.read({ ...o, env }))[0].workspace, null);
});

test('claude: no login is signed_out, an API key unavailable; an answer of another shape is unavailable, not an error', () => {
  const states = (account, usage = {}) => READERS.claude.parse(account, usage, {}).map((a) => a.state);
  assert.deepEqual(states({}), ['signed_out']);
  assert.deepEqual(states({ apiKeySource: 'ANTHROPIC_API_KEY' }), ['unavailable']);
  assert.deepEqual(states({ email: 'jane@example.com' }, { rate_limits_available: true, rate_limits: { seven_day: 'x', model_scoped: {} } }), ['unavailable']);
});

test('antigravity: the windows of each group of models; the account is read from a log of its own, gone afterwards', async (t) => {
  const answer = { status: 'SUCCESS', command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-31T03:41:44Z' }, { id: 'odd', remaining_fraction: 'x' }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1 }] }] } } };
  const o = tool(t, `const fs = require('node:fs'), [, , flag, log, ...rest] = process.argv;
if (flag !== '--log-file' || rest.join(' ') !== 'usage --json') process.exit(9);
fs.writeFileSync(log, 'I1220 server_oauth.go:1] applyAuthResult: email=jane@example.com, authMethod=consumer'); fs.writeFileSync(__dirname + '/where', log);
console.log(${JSON.stringify(JSON.stringify(answer))});`);
  const [a] = await READERS.antigravity.read({ ...o, env: {} });
  assert.deepEqual([a.email, a.state], ['jane@example.com', 'ok']);
  assert.deepEqual(brief(a), [['7 day', 'Gemini', 25, 7 * DAY, '2026-12-31T03:41:44.000Z'], ['5 hour', 'Claude and GPT', 0, 5 * HOUR, null]]);
  assert.equal(fs.existsSync(path.dirname(fs.readFileSync(path.join(o.dir, 'where'), 'utf8'))), false);
  const out = tool(t, "console.error('Please sign in first'); process.exit(1);");
  assert.deepEqual((await READERS.antigravity.read({ ...out, env: {} })).map((x) => x.state), ['signed_out']);
  await assert.rejects(READERS.antigravity.read({ ...tool(t, "console.log('{}');"), env: {} }), /could not read the usage/);
});

test('cursor: asks Cursor alone with the CLI\'s login; a plan that includes nothing has no windows', async (t) => {
  const token = `h.${Buffer.from(JSON.stringify({ sub: 'user-1' })).toString('base64url')}.s`;
  const asked = [];
  let status = 200, plan = { limit: 2000, includedSpend: 500, autoPercentUsed: 10 };
  t.mock.method(globalThis, 'fetch', async (url, o) => {
    asked.push([url, o.headers.authorization, o.redirect]);
    return new Response(JSON.stringify(url.endsWith('GetPlanInfo') ? { planInfo: { planName: 'Pro' } } : { billingCycleStart: String(T), billingCycleEnd: String(T + 30 * DAY), planUsage: plan }), { status });
  });
  const read = async (env = { CURSOR_AUTH_TOKEN: token }) => (await READERS.cursor.read({ env, timeoutMs: 1_000 }))[0];
  const a = await read();
  assert.deepEqual([a.workspace, a.plan, a.state], ['user-1', 'Pro', 'ok']);
  assert.deepEqual(brief(a), [['Included', null, 25, 30 * DAY, '2027-01-19T10:00:00.000Z'], ['Auto', null, 10, 30 * DAY, '2027-01-19T10:00:00.000Z']]);
  assert.ok(asked.length === 2 && asked.every(([url, auth, redirect]) => url.startsWith('https://api2.cursor.sh/') && auth === `Bearer ${token}` && redirect === 'error'));
  plan = { totalPercentUsed: 0 };
  assert.equal((await read()).state, 'unavailable');
  status = 401;
  assert.equal((await read()).state, 'signed_out');
  status = 500;
  await assert.rejects(read(), /Cursor answered 500/);
});

test('cursor: the login is the CLI\'s file; none is signed_out and asks nobody', { skip: process.platform === 'darwin' }, async (t) => {
  const { dir } = tool(t, '');
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, o) => { seen.push(o.headers.authorization); return new Response('{}'); });
  const read = async () => (await READERS.cursor.read({ env: { XDG_CONFIG_HOME: dir, CURSOR_AUTH_TOKEN: '' }, timeoutMs: 1_000 }))[0].state;
  assert.equal(await read(), 'signed_out');
  assert.deepEqual(seen, []);
  fs.mkdirSync(path.join(dir, 'cursor'));
  fs.writeFileSync(path.join(dir, 'cursor/auth.json'), JSON.stringify({ accessToken: 'opaque', refreshToken: 'r' }));
  await read();
  assert.deepEqual(new Set(seen), new Set(['Bearer opaque']));
});

const limit = (o = {}) => ({ id: 'anthropic:7d', label: 'Claude 7 Day', scope: { shared: true }, window: { id: '7d', durationMs: 7 * DAY, resetsAt: T }, amount: { usedFraction: 0.07 }, ...o });
const jane = { email: 'jane@example.com', accountId: 'acct', orgId: 'org' };

test('omp: every account it knows, working, without figures and signed out', () => {
  const all = READERS.omp.parse({ generatedAt: T, reports: [{ provider: 'anthropic', fetchedAt: T - 60_000, limits: [limit(), limit({ id: 'f', label: 'Claude 7 Day (Fable)', scope: { tier: 'fable' } }), limit({ id: 'cap', label: 'Cap', scope: {}, window: {} })],
    metadata: { ...jane, subscriptionPlan: 'Max 20x' }, resetCredits: { availableCount: 2 } }, { provider: 'kimi', limits: [] }],
    accountsWithoutUsage: [{ provider: 'x', ...jane }], disabledCredentials: [{ id: 9, provider: 'y', cause: 'refresh failed' }] });
  assert.deepEqual(all.map((a) => [a.provider, a.state, a.workspace ?? null, a.credential ?? null, a.observed_at]), [
    ['anthropic', 'ok', 'org', null, '2026-12-20T09:59:00.000Z'], ['kimi', 'unavailable', null, null, '2026-12-20T10:00:00.000Z'],
    ['x', 'unavailable', 'org', null, '2026-12-20T10:00:00.000Z'], ['y', 'signed_out', null, 9, '2026-12-20T10:00:00.000Z']]);
  assert.deepEqual([all[0].plan, all[0].resets], ['Max 20x', 2]);
  assert.deepEqual(brief(all[0]).map((w) => w.slice(0, 4)), [['7 day', null, 7, 7 * DAY], ['7 day', 'Fable', 7, 7 * DAY], ['Cap', null, 7, null]]);
});

test('omp: percent from the fraction, else used of limit, over 100 too; malformed entries are skipped, no report at all throws', () => {
  const [a] = READERS.omp.parse({ reports: [null, { provider: 'p', limits: [...[{ usedFraction: 1.25 }, { used: 30, limit: 40 }, { used: 3, limit: 0 }, {}, undefined, { usedFraction: 'x', used: 1, limit: 2 }].map((amount, i) => limit({ id: `w${i}`, amount })), null, limit({ id: 5 })] }],
    accountsWithoutUsage: 'x', disabledCredentials: [null] });
  assert.deepEqual(a.windows.map((w) => [w.id, w.used_percent]), [['w0', 125], ['w1', 75], ['w5', 50]]);
  for (const bad of [null, [], {}, { reports: {} }]) assert.throws(() => READERS.omp.parse(bad), /no usage reports/);
});
