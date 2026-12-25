const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { watchLimits, reportOf, maskEmail } = require('./index');

const NOW = '2026-12-20T10:00:00.000Z';
const window = (o = {}) => ({ id: 'w', label: '7 day', used_percent: 40, duration_ms: 604_800_000, resets_at: '2026-12-24T10:00:00.000Z', ...o });
const found = (o = {}) => ({ provider: 'anthropic', email: 'jane@example.com', workspace: 'org-raw', state: 'ok', source: 0, observed_at: NOW, windows: [window()], ...o });
const idOf = (o, nodeId = 'n-1') => reportOf([found(o)], nodeId)[0].id;

test('an account: masked email, plan, saved resets, windows; nothing that names it', () => {
  const [a] = reportOf([found({ plan: 'Max', resets: 2, windows: [window({ used_percent: 7.000000000000001, tier: 'Fable' })] })], 'n-1');
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...a, id: null }, { id: null, provider: 'anthropic', label: 'j…@example.com', plan: 'Max', state: 'ok', observed_at: NOW, resets_available: 2,
    windows: [{ id: 'w', label: '7 day', tier: 'Fable', used_percent: 7, duration_ms: 604_800_000, resets_at: '2026-12-24T10:00:00.000Z' }] });
  assert.doesNotMatch(JSON.stringify(a), /jane|raw/);
});

test('masking keeps the first character and the domain; what is no email gives no label', () => {
  assert.deepEqual(['jane@example.com', '"a@b"@example.com', '\u{1F600}x@example.com', 'jane', '@example.com', 'jane@', '', null, 5].map(maskEmail),
    ['j…@example.com', '"…@example.com', '\u{1F600}…@example.com', null, null, null, null, null, null]);
});

test('id: the same from every tool and computer; another workspace, person or provider has another; an account that names nothing is this reader\'s own', () => {
  assert.equal(idOf({ email: 'Jane@Example.com', source: 3 }, 'n-2'), idOf({}));
  assert.equal(idOf({ provider: 'google-antigravity', workspace: 'project' }), idOf({ provider: 'google-antigravity', workspace: null })); // one Google account, whatever a tool adds
  const ids = [idOf({}), idOf({ workspace: 'org-2' }), idOf({ email: 'bob@example.com' }), idOf({ provider: 'openai-codex' }),
    ...[[{ source: 0 }], [{ source: 1 }], [{ source: 0, credential: 2 }], [{ source: 0 }, 'n-2']].map(([o, node]) => idOf({ email: null, workspace: null, ...o }, node))];
  assert.equal(new Set(ids).size, ids.length);
});

test('one account from two tools is one entry: the figures of the first that has any, what it does not tell from the other', () => {
  const omp = found({ source: 1, plan: 'Max 20x', resets: 2, windows: [window({ used_percent: 41 })] });
  assert.deepEqual(reportOf([found(), omp], 'n-1').map((a) => [a.plan, a.resets_available, a.windows[0].used_percent]), [['Max 20x', 2, 40]]);
  assert.deepEqual(reportOf([found({ state: 'unavailable', windows: [] }), omp], 'n-1').map((a) => [a.state, a.windows[0].used_percent]), [['ok', 41]]);
});

test('signed_out: only when no tool has the account working', () => {
  const states = (...o) => reportOf([found(), ...o.map((x) => found({ state: 'signed_out', windows: [], source: 1, ...x }))], 'n-1').map((a) => a.state);
  assert.deepEqual(states({}), ['ok']);
  assert.deepEqual(states({ workspace: null }), ['ok']);                  // an old sign-in from before workspaces were kept
  assert.deepEqual(states({ workspace: 'org-2' }), ['ok', 'signed_out']); // another subscription of the same person
  assert.deepEqual(states({ email: null, workspace: null }), ['ok', 'signed_out']);
});

async function until(what, check, ms = 8_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// An omp whose answers are scripted: `body` runs with n (which start this is, from 1) and good(percent).
function watched(t, bodies, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-limits-'));
  const logs = [], starts = [];
  let fresh = 0;
  const sources = bodies.map((body, i) => {
    const count = path.join(dir, `starts${i}`), script = path.join(dir, `omp${i}.js`);
    starts.push(() => fs.readFileSync(count, 'utf8').length);
    fs.writeFileSync(count, '');
    fs.writeFileSync(script, `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(count)}, 'x');\nconst n = fs.readFileSync(${JSON.stringify(count)}, 'utf8').length;
const good = (percent) => console.log(JSON.stringify({ reports: [{ provider: 'p${i}', limits: [{ id: 'w', amount: { usedFraction: percent / 100 } }] }] }));\n${body}\n`);
    return { read: 'omp', argv: [process.execPath, script], env: {} };
  });
  const w = watchLimits({ sources, nodeId: 'n-1', onFresh: () => { fresh += 1; }, log: (l) => logs.push(l), everyMs: 20, ...o });
  t.after(() => { w.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { w, logs, starts, fresh: () => fresh, percents: () => w.current()?.map((a) => a.windows[0].used_percent) };
}

test('watching: asks at start without waiting for the interval; a question still open is not asked again', async (t) => {
  const c = watched(t, ['setTimeout(() => good(12), 400);']);
  assert.equal(c.w.current(), undefined);
  await until('the first answer', () => c.fresh() === 1);
  assert.equal(c.starts[0](), 1); // twenty intervals went by
  assert.deepEqual(c.percents(), [12]);
  await until('the next answer', () => c.fresh() === 2);
});

test('watching: nothing is reported until every source has answered or failed; a source that fails keeps its last figures and does not hold back the others', async (t) => {
  const c = watched(t, ['good(n);', `if (n < 3) process.exit(3);\nelse if (n === 3) good(50);\nelse if (n < 6) { console.log('jane@example.com is not JSON'); }\nelse good(60);`]);
  await until('the second source', () => c.percents()?.includes(50));
  await until('its failure', () => c.starts[1]() >= 5);
  assert.ok(c.percents().includes(50) || c.percents().includes(60));
  await until('recovery', () => c.percents().includes(60));
  assert.ok(c.percents()[0] > 1);
  assert.deepEqual(c.logs, ['[limits] omp: it exited with 3', '[limits] omp: works again', '[limits] omp: its output is not JSON', '[limits] omp: works again']);
  const slow = watched(t, ['good(1);', 'setTimeout(() => good(2), 300);']);
  await until('both', () => slow.fresh() > 0);
  assert.deepEqual(slow.percents(), [1, 2]);
});

test('watching: a tool that is missing, hangs or floods shows its provider as unavailable', async (t) => {
  const logs = [], dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-limits-'));
  const script = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return [process.execPath, f]; };
  const w = watchLimits({ nodeId: 'n-1', onFresh() {}, log: (l) => logs.push(l), timeoutMs: 1_000, sources: [
    { read: 'codex', argv: ['/nonexistent/codex'], env: {} },
    { read: 'claude', argv: script('hang.js', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"), env: { CLAUDE_CONFIG_DIR: '/work' } },
    { read: 'antigravity', argv: script('flood.js', "process.stdout.write('x'.repeat(2 << 20)); setInterval(() => {}, 1000);"), env: {} },
    { read: 'omp', argv: ['/nonexistent/omp'], env: {} }] });
  t.after(() => { w.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await until('all', () => w.current());
  assert.deepEqual(w.current().map((a) => [a.provider, a.state, a.label, a.windows]), ['openai-codex', 'anthropic', 'google-antigravity'].map((p) => [p, 'unavailable', null, []]));
  const said = logs.join('\n');
  assert.match(said, /codex: .*ENOENT/);
  assert.match(said, /claude \/work: no answer in 1 s/);
  assert.match(said, /antigravity: it printed more than 1048576 bytes/);
});
