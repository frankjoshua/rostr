const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseLimits, watchLimits, maskEmail } = require('./limits');

const T = Date.parse('2026-12-20T10:00:00Z');
const HOUR = 3_600_000;
const limit = (o = {}) => ({ id: 'anthropic:5h', label: 'Claude 5 Hour', scope: { provider: 'anthropic', windowId: '5h', shared: true },
  window: { id: '5h', label: '5 Hour', durationMs: 5 * HOUR, resetsAt: T + HOUR }, amount: { used: 7, limit: 100, usedFraction: 0.07, unit: 'percent' }, status: 'ok', ...o });
const jane = { email: 'jane@example.com', accountId: 'acct-jane-raw', orgId: 'org-raw', orgName: 'Example Org' };
const report = (o = {}) => ({ provider: 'anthropic', fetchedAt: T - 60_000, limits: [limit()], metadata: { ...jane, subscriptionPlan: 'Max 20x', credentialId: 3 }, ...o });
const output = (o = {}) => ({ generatedAt: T, reports: [report()], accountsWithoutUsage: [], disabledCredentials: [], capacity: {}, ...o });
const parse = (o, nodeId = 'n-1') => parseLimits(output(o), { nodeId, now: T });

test('an account: masked email, plan, saved resets, fetch time, its windows; nothing that names it', () => {
  const [a, ...rest] = parse({ reports: [report({ resetCredits: { availableCount: 2, redeemableCount: 1 } })] });
  assert.deepEqual(rest, []);
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...a, id: null }, {
    id: null, provider: 'anthropic', label: 'j…@example.com', plan: 'Max 20x', state: 'ok', observed_at: '2026-12-20T09:59:00.000Z', resets_available: 2,
    windows: [{ id: 'anthropic:5h', label: 'Claude 5 Hour', tier: null, used_percent: 7, duration_ms: 5 * HOUR, resets_at: '2026-12-20T11:00:00.000Z' }],
  });
  const all = JSON.stringify(parse({ accountsWithoutUsage: [{ provider: 'x', type: 'oauth', ...jane }],
    disabledCredentials: [{ id: 9, provider: 'y', type: 'oauth', cause: 'refresh failed for jane@example.com', ...jane }] }));
  assert.doesNotMatch(all, /jane|raw|Example Org|refresh/);
});

test('percent: from the fraction, else used of limit, over 100 too; a window with neither is left out', () => {
  const windows = (...amounts) => parse({ reports: [report({ limits: amounts.map((amount, i) => limit({ id: `w${i}`, amount })) })] })[0].windows.map((w) => [w.id, w.used_percent]);
  assert.deepEqual(windows({ usedFraction: 1.25 }, { usedFraction: 0 }, { used: 30, limit: 40 }, { used: 3, limit: 0 }, { used: 5 }, {}, undefined, { usedFraction: 'x', used: 1, limit: 2 }),
    [['w0', 125], ['w1', 0], ['w2', 75], ['w7', 50]]);
});

test('a window: its tier; a duration or reset the provider does not give is null', () => {
  const [a] = parse({ reports: [report({ limits: [limit({ scope: { tier: 'fable' } }), limit({ id: 'cap', window: { id: 'cap', label: 'Cap' } }), limit({ id: 'bare', label: undefined, window: undefined, scope: undefined })] })] });
  assert.deepEqual(a.windows.map((w) => [w.id, w.label, w.tier, w.duration_ms, w.resets_at]), [
    ['anthropic:5h', 'Claude 5 Hour', 'fable', 5 * HOUR, '2026-12-20T11:00:00.000Z'], ['cap', 'Claude 5 Hour', null, null, null], ['bare', 'bare', null, null, null]]);
});

test('plan: planType where a provider sends that; none is null', () => {
  const plan = (metadata) => parse({ reports: [report({ metadata: { ...jane, ...metadata } })] })[0].plan;
  assert.deepEqual([plan({ planType: 'pro' }), plan({ plan: 'team' }), plan({}), plan({ planType: 7 })], ['pro', 'team', null, null]);
});

test('masking keeps the first character and the domain; what is no email gives no label', () => {
  assert.deepEqual(['jane@example.com', 'j@example.com', '"a@b"@example.com', '\u{1F600}x@example.com', 'jane', '@example.com', 'jane@', '', null, 5].map(maskEmail),
    ['j…@example.com', 'j…@example.com', '"…@example.com', '\u{1F600}…@example.com', null, null, null, null, null, null]);
});

test('id: the same on every computer; another account, organisation or member of a shared workspace has another', () => {
  const id = (who, nodeId, provider = 'openai-codex') => parse({ reports: [report({ provider, metadata: who })] }, nodeId)[0].id;
  assert.equal(id({ ...jane, credentialId: 1 }, 'n-1'), id({ ...jane, email: 'Jane@Example.com', credentialId: 8 }, 'n-2'));
  const ids = [id(jane, 'n-1'), id({ ...jane, orgId: 'org-2' }, 'n-1'), id({ ...jane, accountId: 'other' }, 'n-1'), id({ ...jane, email: 'bob@example.com' }, 'n-1'), id(jane, 'n-1', 'anthropic'),
    id({ credentialId: 1 }, 'n-1'), id({ credentialId: 2 }, 'n-1'), id({ credentialId: 1 }, 'n-2')]; // API keys name no account: never merged across computers
  assert.equal(new Set(ids).size, ids.length);
});

test('signed_out: a disabled credential, unless the account also has a working one', () => {
  const gone = (o) => ({ id: 9, provider: 'anthropic', type: 'oauth', cause: 'expired', email: jane.email, accountId: jane.accountId, disabledAtMs: T - HOUR, ...o });
  const states = (o) => parse(o).map((a) => a.state);
  assert.deepEqual(states({ disabledCredentials: [gone()] }), ['ok']);                                   // an older row without the organisation
  assert.deepEqual(states({ disabledCredentials: [gone({ orgId: 'org-2' })] }), ['ok', 'signed_out']);   // another subscription of the same person
  assert.deepEqual(states({ disabledCredentials: [gone({ provider: 'openai-codex' })] }), ['ok', 'signed_out']);
  assert.deepEqual(states({ reports: [], accountsWithoutUsage: [{ provider: 'anthropic', type: 'oauth', ...jane }], disabledCredentials: [gone()] }), ['unavailable']);
  const [a] = parse({ reports: [], disabledCredentials: [gone()] });
  assert.deepEqual({ ...a, id: null }, { id: null, provider: 'anthropic', label: 'j…@example.com', plan: null, state: 'signed_out', observed_at: '2026-12-20T10:00:00.000Z', resets_available: null, windows: [] });
});

test('unavailable: an account without a report, or with a report that has no limits; two credentials of one account are one entry, with the figures', () => {
  assert.deepEqual(parse({ reports: [report({ limits: [] })], accountsWithoutUsage: [{ provider: 'kimi', type: 'api_key' }] }).map((a) => [a.provider, a.state, a.windows, a.plan]),
    [['anthropic', 'unavailable', [], 'Max 20x'], ['kimi', 'unavailable', [], null]]);
  assert.deepEqual(parse({ reports: [report({ limits: [] }), report()] }).map((a) => a.state), ['ok']);
});

test('malformed: no usage report at all throws; bad entries in one are skipped', () => {
  for (const bad of [null, [], 'x', {}, { reports: {} }]) assert.throws(() => parseLimits(bad, { nodeId: 'n-1' }), /no usage reports/);
  const accounts = parse({ generatedAt: 'x', reports: [null, 7, {}, { provider: 3 }, report({ fetchedAt: 9e99, limits: [null, {}, limit({ id: 5 }), limit({ window: { resetsAt: 9e99, durationMs: -1 } })], metadata: null, resetCredits: { availableCount: -1 } })],
    accountsWithoutUsage: 'x', disabledCredentials: [null, 'x', {}] });
  assert.deepEqual(accounts.map((a) => [a.provider, a.label, a.observed_at, a.resets_available, a.windows.map((w) => [w.id, w.duration_ms, w.resets_at])]),
    [['anthropic', null, '2026-12-20T10:00:00.000Z', null, [['anthropic:5h', null, null]]]]);
});

// A command that notes each start in `starts` and then runs `body` (with `n`: which start this is, from 1).
function command(t, body, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-limits-'));
  const starts = path.join(dir, 'starts'), script = path.join(dir, 'usage.js');
  fs.writeFileSync(starts, '');
  fs.writeFileSync(script, `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(starts)}, 'x');\n`
    + `const n = fs.readFileSync(${JSON.stringify(starts)}, 'utf8').length;\nconst good = (percent) => console.log(JSON.stringify({ reports: [{ provider: 'p', limits: [{ id: 'w', amount: { usedFraction: percent / 100 } }] }] }));\n${body}\n`);
  const logs = [];
  let fresh = 0;
  const watched = watchLimits({ argv: [process.execPath, script], nodeId: 'n-1', onFresh: () => { fresh += 1; }, log: (l) => logs.push(l), everyMs: 20, ...o });
  t.after(() => { watched.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { logs, fresh: () => fresh, starts: () => fs.readFileSync(starts, 'utf8').length, percent: () => watched.current()?.[0].windows[0].used_percent };
}
async function until(what, check, ms = 8_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('runner: runs at start without waiting for the interval; a run still going is not joined by another', async (t) => {
  const c = command(t, 'setTimeout(() => good(12), 400);');
  assert.equal(c.percent(), undefined);
  await until('the first value', () => c.fresh() === 1);
  assert.equal(c.starts(), 1); // twenty intervals went by
  assert.equal(c.percent(), 12);
  await until('the next run', () => c.fresh() === 2);
  const once = command(t, 'good(3);', { everyMs: 3_600_000 });
  await until('the run at start', () => once.fresh() === 1);
});

test('runner: a failure keeps the last value and is logged once, another kind again; recovery is logged; output never is', async (t) => {
  const c = command(t, `if (n === 1) good(5);
else if (n < 5) { console.error('no network'); process.exit(3); }
else if (n < 8) console.log('jane@example.com is not JSON');
else if (n < 10) console.log('{}');
else good(9);`);
  await until('the failures', () => c.starts() >= 9);
  assert.equal(c.percent(), 5);
  await until('recovery', () => c.percent() === 9);
  assert.deepEqual(c.logs.map((l) => l.replace(process.execPath, 'cmd')), ['[limits] cmd: it exited with 3: no network',
    '[limits] cmd: its output is not JSON', '[limits] cmd: its output has no usage reports', '[limits] works again']);
});

test('runner: a command that hangs is stopped at the timeout and tried again; too much output and a missing command are failures', async (t) => {
  const hangs = command(t, "process.on('SIGTERM', () => {}); if (n === 1) setInterval(() => {}, 1000); else good(1);", { timeoutMs: 500 });
  await until('the timeout and the next run', () => hangs.percent() === 1);
  assert.deepEqual(hangs.logs, [`[limits] ${process.execPath}: no answer in 0.5 s`, '[limits] works again']);
  const floods = command(t, "process.stdout.write('x'.repeat(2 << 20));");
  await until('the output limit', () => floods.logs.length > 0);
  assert.match(floods.logs[0], /it printed more than 1048576 bytes/);
  const missing = command(t, '', { argv: ['/nonexistent/usage'] });
  await until('the missing command', () => missing.logs.length > 0);
  assert.match(missing.logs[0], /ENOENT/);
  const impossible = command(t, '', { argv: ['a\0b'] }); // refused by Node before anything starts
  await until('the refused command', () => impossible.logs.length > 0);
});
