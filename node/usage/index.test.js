const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectUsage, usageAgents, emptyState, hourOf } = require('./index');

const A = '0192f1c4-0000-7000-8000-000000a3f9c2';
const B = '0192f1c4-0000-7000-8000-0000000bb001';
const NOW = Date.parse('2026-10-07T00:00:00Z');
const H = 3600_000;

// omp-format lines are the vehicle; what is tested here is the incremental bookkeeping
const line = (minute, input, output, model = 'claude-opus-5-5') => `${JSON.stringify({
  type: 'message', id: 'm', parentId: null, timestamp: `2026-10-06T22:${String(minute).padStart(2, '0')}:00.000Z`,
  message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(40) }], model, usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: input / 1e6 } } },
})}\n`;

function session() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-usage-'));
  const file = path.join(h, 'session.jsonl');
  return { h, file, agents: [{ agent_id: A, kind: 'omp', session: file, cwd: null, env: {} }] };
}
const total = (items) => items.map((i) => [i.model, i.input, i.output, i.cost]);

test('a pass reads only new bytes and reports full totals for the keys that changed', () => {
  const { h, file, agents } = session();
  fs.writeFileSync(file, line(1, 10, 1) + line(2, 20, 2, 'gpt-5.6'));
  const state = emptyState();
  assert.deepEqual(total(collectUsage(agents, state, { home: h, now: NOW })), [['claude-opus-5-5', 10, 1, 0.00001], ['gpt-5.6', 20, 2, 0.00002]]);
  assert.deepEqual(collectUsage(agents, state, { home: h, now: NOW + 1 }), []); // nothing new, nothing counted twice
  fs.appendFileSync(file, line(3, 5, 5));
  assert.deepEqual(total(collectUsage(agents, state, { home: h, now: NOW + 2 })), [['claude-opus-5-5', 15, 6, 0.000015]]);
});

test('a line still being written waits for its newline', () => {
  const { h, file, agents } = session();
  const l = line(1, 10, 1);
  fs.writeFileSync(file, l.slice(0, 50));
  const state = emptyState();
  assert.deepEqual(collectUsage(agents, state, { home: h, now: NOW }), []);
  fs.appendFileSync(file, l.slice(50));
  assert.deepEqual(total(collectUsage(agents, state, { home: h, now: NOW + 1 })), [['claude-opus-5-5', 10, 1, 0.00001]]);
});

test('a replaced or shrunk file is read again from 0 without counting it twice; lost state gives the same totals', () => {
  const { h, file, agents } = session();
  fs.writeFileSync(file, line(1, 10, 1) + line(2, 20, 2));
  const state = emptyState();
  collectUsage(agents, state, { home: h, now: NOW });

  fs.writeFileSync(file, line(1, 10, 1)); // same inode, shorter
  assert.deepEqual(total(collectUsage(agents, state, { home: h, now: NOW + 1 })), [['claude-opus-5-5', 10, 1, 0.00001]]);

  const tmp = `${file}.new`; // replaced (new inode), longer than the old offset
  fs.writeFileSync(tmp, line(1, 10, 1) + line(2, 1, 1) + line(3, 1, 1));
  fs.renameSync(tmp, file);
  assert.deepEqual(total(collectUsage(agents, state, { home: h, now: NOW + 2 })), [['claude-opus-5-5', 12, 3, 0.000012]]);

  assert.deepEqual(total(collectUsage(agents, emptyState(), { home: h, now: NOW + 3 })), [['claude-opus-5-5', 12, 3, 0.000012]]);
});

test('the per-pass byte budget spreads a first scan over passes and never hands out a partial total', () => {
  const { h, file, agents } = session();
  let text = '';
  for (let m = 0; m < 40; m++) text += line(m, 1, 1);
  fs.writeFileSync(file, text);
  fs.mkdirSync(path.join(h, 'session'));
  fs.writeFileSync(path.join(h, 'session', '__advisor.scribe.jsonl'), line(5, 7, 7, 'gpt-5.6'));
  const state = emptyState();
  const seen = [];
  let passes = 0;
  while (passes < 100) {
    passes++;
    const items = collectUsage(agents, state, { home: h, now: NOW + passes, budget: 1000 });
    seen.push(...items);
    if (state.files[`${A} ${file}`].offset === text.length && !state.dirty.length) break;
  }
  assert.ok(passes > 5, `took ${passes} passes`);
  assert.deepEqual(seen.filter((i) => i.role === 'main').map((i) => i.input), [40]); // once, complete
  assert.deepEqual(seen.filter((i) => i.role === 'advisor').map((i) => i.input), [7]);
});

test('a line longer than a whole pass budget is skipped; the lines after it count', () => {
  const { h, file, agents } = session();
  const huge = `{"type":"custom","data":"${'y'.repeat(5000)}"}\n`;
  fs.writeFileSync(file, line(1, 10, 1) + huge + line(2, 20, 2));
  const state = emptyState();
  const seen = [];
  for (let p = 0; p < 20; p++) seen.push(...collectUsage(agents, state, { home: h, now: NOW + p, budget: 1000 }));
  assert.deepEqual(seen.map((i) => i.input), [30]); // handed out once the file is caught up
});

test('keys untouched for 48 h and files not seen for 48 h are forgotten', () => {
  const { h, file, agents } = session();
  fs.writeFileSync(file, line(1, 10, 1));
  const state = emptyState();
  collectUsage(agents, state, { home: h, now: NOW });
  collectUsage(agents, state, { home: h, now: NOW + 47 * H });
  assert.equal(Object.keys(state.keys).length, 1);
  collectUsage(agents, state, { home: h, now: NOW + 49 * H });
  assert.equal(Object.keys(state.keys).length, 0);
  assert.equal(Object.keys(state.files).length, 1); // still located every pass
  collectUsage([], state, { home: h, now: NOW + 98 * H });
  assert.deepEqual(state.files, {});
});

test('a reader failure is logged and the pass goes on with the other agents', () => {
  const { h, file, agents } = session();
  fs.writeFileSync(file, line(1, 10, 1));
  const logs = [];
  const items = collectUsage([{ agent_id: B, kind: 'claude', session: 'x', cwd: null, env: null }, ...agents], emptyState(), { home: h, now: NOW, log: (m) => logs.push(m) });
  assert.deepEqual(total(items), [['claude-opus-5-5', 10, 1, 0.00001]]);
  assert.match(logs[0], /usage: claude agent 0192f1c4-0000-7000-8000-0000000bb001/);
});

test('usageAgents: bound agents of a kind with a reader; the pane session wins over the recorded one', () => {
  const desired = [
    { id: A, kind: 'claude', cwd: '/w/a', session_id: 'S-old', env: { CLAUDE_CONFIG_DIR: '/c' } },
    { id: B, kind: 'omp', cwd: '/w/b', session_id: null, env: {} },
    { id: 'c', kind: 'pi', cwd: '/w/c', session_id: null, env: {} },
    { id: 'd', kind: 'codex', cwd: '/w/d', session_id: 'S-d', env: {} },
  ];
  const observed = [
    { pane_id: 'p1', kind: 'claude', cwd: '/w/a', session_id: 'S-new' },
    { pane_id: 'p2', kind: null, cwd: '/w/b', session_id: null },
    { pane_id: 'p3', kind: 'pi', cwd: '/w/c', session_id: null },
  ];
  assert.deepEqual(usageAgents(desired, { [A]: { pane_id: 'p1' }, [B]: { pane_id: 'p2' }, c: { pane_id: 'p3' } }, observed), [
    { agent_id: A, kind: 'claude', cwd: '/w/a', env: { CLAUDE_CONFIG_DIR: '/c' }, session: 'S-new' },
    { agent_id: B, kind: 'omp', cwd: '/w/b', env: {}, session: null },
  ]);
});

test('hourOf: UTC hour start without milliseconds', () => {
  assert.equal(hourOf('2026-10-06T23:59:59.999Z'), '2026-10-06T23:00:00Z');
  assert.equal(hourOf('2026-10-07T01:30:00+02:00'), '2026-10-06T23:00:00Z');
  assert.equal(hourOf('nope'), null);
  assert.equal(hourOf(undefined), null);
});
