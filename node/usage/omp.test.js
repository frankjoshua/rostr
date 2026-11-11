const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectUsage, emptyState } = require('./index');
const { projectDir } = require('./omp');

const A = '0192f1c4-0000-7000-8000-000000a3f9c2';
const ID = '01a10422-51ba-70fd-8615-7d3fd5866173';
const jsonl = (...rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

// omp line shapes (synthetic content, real field names)
const usage = (input, output, cacheRead, cacheWrite, total, extra = {}) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, ...extra,
  ...(total !== null && { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } }),
});
const msg = (timestamp, model, u) => ({ type: 'message', id: 'a1b2c3d4', parentId: null, timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: 'anthropic-messages', provider: 'anthropic', model, usage: u, stopReason: 'stop' } });
const header = (cwd) => [
  { type: 'title', v: 1, title: '', updatedAt: '2026-10-06T22:00:00.000Z', pad: '        ' },
  { type: 'session', version: 3, id: ID, timestamp: '2026-10-06T22:00:00.000Z', cwd },
  { type: 'message', id: 'u1', parentId: null, timestamp: '2026-10-06T22:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
];

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-omp-'));
  const dir = path.join(h, '.omp/agent/sessions/-agents-alice');
  const main = path.join(dir, `2026-10-06T22-00-00-000Z_${ID}.jsonl`);
  fs.mkdirSync(path.join(dir, `2026-10-06T22-00-00-000Z_${ID}/Scout`), { recursive: true });
  fs.writeFileSync(main, jsonl(
    ...header(path.join(h, 'agents/alice')),
    msg('2026-10-06T22:10:00.000Z', 'claude-opus-5-5', usage(4, 250, 15802, 1302, 0.0185924)),
    '{"type":"message","truncated',                                                   // a bad line is skipped
    { type: 'model_usage', id: 'd2cccb9d', parentId: 'a1b2c3d4', timestamp: '2026-10-06T22:45:08.767Z', purpose: 'cache-warm', api: 'anthropic-messages', provider: 'anthropic', model: 'claude-opus-5-5', usage: usage(2, 3, 26036, 0, 0.0052752), stopReason: 'aborted' },
    msg('2026-10-06T22:20:00.000Z', 'claude-opus-5-5', usage(2, 206, 17104, 1130, 0.0165888)),
    msg('2026-10-06T23:05:00.000Z', 'claude-opus-5-5', usage(10, 100, 0, 0, null)),   // no cost in the file
  ));
  const side = main.slice(0, -'.jsonl'.length);
  fs.writeFileSync(path.join(side, '__advisor.scribe.jsonl'), jsonl(
    { type: 'session', version: 3, id: 'x', timestamp: '2026-10-06T22:04:22.592Z', cwd: '/x' },
    msg('2026-10-06T22:04:25.754Z', 'gpt-5.6-sol', usage(4345, 22, 0, 0, 0.01782, { reasoningTokens: 16 })),
  ));
  fs.writeFileSync(path.join(side, 'Scout.jsonl'), jsonl(msg('2026-10-06T22:30:00.000Z', 'claude-sonnet-5-5', usage(1, 2, 3, 4, 0.001))));
  fs.writeFileSync(path.join(side, 'Scout/Scout.Helper.jsonl'), jsonl(msg('2026-10-06T22:31:00.000Z', 'claude-sonnet-5-5', usage(5, 6, 7, 8, 0.002))));
  fs.writeFileSync(path.join(side, '1046.bash-original.log'), 'not jsonl\n');
  return { h, dir, main };
}

const NOW = Date.parse('2026-10-07T00:00:00Z');
const byKey = (items) => Object.fromEntries(items.map((i) => [`${i.role}/${i.name}/${i.model}/${i.hour}`, i]));
const nums = (i) => [i.input, i.output, i.cache_read, i.cache_write, i.reasoning, i.cost];

test('omp: main, helper (by purpose), advisor and subagents (nested too), per model and hour; cost from the file', () => {
  const { h, main } = home();
  const items = collectUsage([{ agent_id: A, kind: 'omp', session: main, cwd: null, env: {} }], emptyState(), { home: h, now: NOW, prices: { 'claude-opus-5-5': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } } });
  assert.ok(items.every((i) => i.agent_id === A && i.session === main));
  const k = byKey(items);
  assert.deepEqual(Object.keys(k).sort(), [
    'advisor/scribe/gpt-5.6-sol/2026-10-06T22:00:00Z',
    'helper/cache-warm/claude-opus-5-5/2026-10-06T22:00:00Z',
    'main/null/claude-opus-5-5/2026-10-06T22:00:00Z',
    'main/null/claude-opus-5-5/2026-10-06T23:00:00Z',
    'subagent/Scout.Helper/claude-sonnet-5-5/2026-10-06T22:00:00Z',
    'subagent/Scout/claude-sonnet-5-5/2026-10-06T22:00:00Z',
  ]);
  assert.deepEqual(nums(k['main/null/claude-opus-5-5/2026-10-06T22:00:00Z']), [6, 456, 32906, 2432, 0, 0.0351812]);
  assert.deepEqual(nums(k['helper/cache-warm/claude-opus-5-5/2026-10-06T22:00:00Z']), [2, 3, 26036, 0, 0, 0.0052752]);
  assert.deepEqual(nums(k['advisor/scribe/gpt-5.6-sol/2026-10-06T22:00:00Z']), [4345, 22, 0, 0, 16, 0.01782]);
  assert.deepEqual(nums(k['subagent/Scout.Helper/claude-sonnet-5-5/2026-10-06T22:00:00Z']), [5, 6, 7, 8, 0, 0.002]);
  // a line without cost is priced from the table: 10 × 5 + 100 × 25 per million
  assert.deepEqual(nums(k['main/null/claude-opus-5-5/2026-10-06T23:00:00Z']), [10, 100, 0, 0, 0, 0.00255]);
  assert.equal(k['main/null/claude-opus-5-5/2026-10-06T22:00:00Z'].name, null);
});

test('omp: no price and no cost in the file → cost null', () => {
  const { h, main } = home();
  const k = byKey(collectUsage([{ agent_id: A, kind: 'omp', session: main, cwd: null, env: {} }], emptyState(), { home: h, now: NOW }));
  assert.equal(k['main/null/claude-opus-5-5/2026-10-06T23:00:00Z'].cost, null);
  assert.equal(k['main/null/claude-opus-5-5/2026-10-06T22:00:00Z'].cost, 0.0351812);
});

test('omp: session found by id, and with no session the newest file in the cwd project folder', () => {
  const { h, dir, main } = home();
  const byId = collectUsage([{ agent_id: A, kind: 'omp', session: ID, cwd: null, env: {} }], emptyState(), { home: h, now: NOW });
  assert.equal(byId.length, 6);
  assert.ok(byId.every((i) => i.session === ID));

  const older = path.join(dir, '2026-10-01T10-00-00-000Z_0000.jsonl');
  fs.writeFileSync(older, jsonl(msg('2026-10-01T10:00:00.000Z', 'm', usage(1, 1, 0, 0, 1))));
  fs.utimesSync(older, new Date('2026-10-01T10:00:00Z'), new Date('2026-10-01T10:00:00Z'));
  const byCwd = collectUsage([{ agent_id: A, kind: 'omp', session: null, cwd: path.join(h, 'agents/alice'), env: {} }], emptyState(), { home: h, now: NOW });
  assert.equal(byCwd.length, 6);
  assert.ok(byCwd.every((i) => i.session === main)); // the path, as omp's integration reports it later
});

test('omp project folder: cwd relative to $HOME with / → -', () => {
  assert.equal(projectDir('/home/u/agents/CIO', '/home/u'), '-agents-CIO');
  assert.equal(projectDir('/home/u', '/home/u'), '-');
  assert.equal(projectDir('/tmp/wake-size-test', '/home/u'), '-tmp-wake-size-test');
  assert.equal(projectDir('/home/user2/x', '/home/u'), '-home-user2-x');
});

test('omp: an absurd count in a line counts as 0, so its total stays one the server accepts', () => {
  const { h, main } = home();
  fs.appendFileSync(main, jsonl(msg('2026-10-06T23:06:00.000Z', 'claude-opus-5-5', usage(1e20, 5, 0, 0, null))));
  const k = byKey(collectUsage([{ agent_id: A, kind: 'omp', session: main, cwd: null, env: {} }], emptyState(), { home: h, now: NOW }));
  assert.deepEqual(nums(k['main/null/claude-opus-5-5/2026-10-06T23:00:00Z']).slice(0, 4), [10, 105, 0, 0]);
});
