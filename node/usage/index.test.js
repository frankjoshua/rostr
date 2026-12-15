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
const line = (minute, input, output, model = 'claude-opus-5-5', hour = 22) => `${JSON.stringify({
  type: 'message', id: 'm', parentId: null, timestamp: `2026-10-06T${hour}:${String(minute).padStart(2, '0')}:00.000Z`,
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
    if (state.files[file].offset === text.length && !state.dirty.length) break;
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
    { id: 'p1', kind: 'claude', cwd: '/w/a', session_id: 'S-new' },
    { id: 'p2', kind: null, cwd: '/w/b', session_id: null },
    { id: 'p3', kind: 'pi', cwd: '/w/c', session_id: null },
  ];
  assert.deepEqual(usageAgents(desired, { [A]: { instance_id: 'p1' }, [B]: { instance_id: 'p2' }, c: { instance_id: 'p3' } }, observed), [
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

// several agents, each on its own file in one folder
function sessions(...ids) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-usage-'));
  const files = ids.map((id, i) => path.join(h, `s${i}.jsonl`));
  return { h, files, agents: ids.map((id, i) => ({ agent_id: id, kind: 'omp', session: files[i], cwd: null, env: {} })) };
}
const C = '0192f1c4-0000-7000-8000-0000000cc001';
const inputs = (items) => Object.fromEntries(items.map((i) => [i.agent_id, i.input]));

test('an oversized record is skipped although earlier files used part of the pass budget', () => {
  const { h, files, agents } = sessions(A, B, C);
  fs.writeFileSync(files[0], line(1, 1, 1));
  fs.writeFileSync(files[1], line(1, 10, 1) + `{"type":"custom","data":"${'y'.repeat(5000)}"}\n` + line(2, 20, 2));
  fs.writeFileSync(files[2], line(1, 7, 7));
  const state = emptyState();
  const last = {};
  for (let p = 0; p < 60; p++) {
    fs.appendFileSync(files[0], line(1, 1, 1)); // the first agent is busy: no later file ever gets a whole budget
    Object.assign(last, inputs(collectUsage(agents, state, { home: h, now: NOW + p, budget: 1000 })));
  }
  assert.deepEqual(last, { [A]: 61, [B]: 30, [C]: 7 });
});

test('a large backlog does not keep the agents after it waiting', () => {
  const { h, files, agents } = sessions(A, B);
  fs.writeFileSync(files[0], Array.from({ length: 200 }, () => line(1, 1, 1)).join(''));
  fs.writeFileSync(files[1], line(1, 7, 7));
  const state = emptyState();
  const last = {};
  for (let p = 0; p < 3; p++) Object.assign(last, inputs(collectUsage(agents, state, { home: h, now: NOW + p, budget: 1000 })));
  assert.deepEqual(last, { [B]: 7 });
  for (let p = 3; p < 400 && !(A in last); p++) Object.assign(last, inputs(collectUsage(agents, state, { home: h, now: NOW + p, budget: 1000 })));
  assert.deepEqual(last, { [A]: 200, [B]: 7 });
});

test('a session file is counted for one agent: the one that names it, else the first to find it newest in its folder', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-usage-'));
  const cwd = path.join(h, 'work');
  const file = path.join(h, '.omp/agent/sessions/-work/2026-10-06T22-00-00-000Z_s1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, line(1, 10, 1));
  const named = { agent_id: A, kind: 'omp', session: file, cwd, env: {} };
  const guessing = (id) => ({ agent_id: id, kind: 'omp', session: null, cwd, env: {} }); // no session reported yet
  assert.deepEqual(inputs(collectUsage([guessing(B), named], emptyState(), { home: h, now: NOW })), { [A]: 10 });
  assert.deepEqual(inputs(collectUsage([guessing(B), guessing(C)], emptyState(), { home: h, now: NOW })), { [B]: 10 });

  // across passes: the file moves to the agent that names it, which goes on where the other stopped
  const state = emptyState();
  assert.deepEqual(inputs(collectUsage([guessing(B)], state, { home: h, now: NOW })), { [B]: 10 });
  const usageSessions = {};
  assert.deepEqual(collectUsage([guessing(B), guessing(C)], state, { home: h, now: NOW, usageSessions }), []);
  assert.deepEqual(usageSessions, { [B]: file });
  fs.appendFileSync(file, line(2, 5, 1));
  assert.deepEqual(inputs(collectUsage([guessing(B), named], state, { home: h, now: NOW + 1 })), { [A]: 5 });
  assert.deepEqual(collectUsage([guessing(B), named], state, { home: h, now: NOW + 2 }), []);
});

test('a replaced file hands out no partial total while it is read again', () => {
  const { h, file, agents } = session();
  const text = Array.from({ length: 20 }, (_, m) => line(m, 1, 1)).join('') + Array.from({ length: 20 }, (_, m) => line(m, 1, 1, undefined, 23)).join('');
  fs.writeFileSync(file, text);
  const state = emptyState();
  assert.deepEqual(collectUsage(agents, state, { home: h, now: NOW }).map((i) => i.input), [20, 20]);
  fs.writeFileSync(`${file}.new`, text + line(30, 1, 1, undefined, 23));
  fs.renameSync(`${file}.new`, file);
  const seen = [];
  for (let p = 1; p < 100; p++) seen.push(...collectUsage(agents, state, { home: h, now: NOW + p, budget: 1000 }));
  assert.deepEqual(seen.map((i) => [i.hour, i.input]), [['2026-10-06T22:00:00Z', 20], ['2026-10-06T23:00:00Z', 21]]);
});

test('a total fed by two files waits until both are read', () => {
  const { h, file, agents } = session();
  fs.writeFileSync(file, line(1, 1, 1));
  for (const dir of ['x', 'y']) { // two subagents of one name: one total
    fs.mkdirSync(path.join(h, 'session', dir), { recursive: true });
    fs.writeFileSync(path.join(h, 'session', dir, 'Scout.jsonl'), line(5, 2, 2) + line(6, 2, 2));
  }
  const state = emptyState();
  const seen = [];
  const budget = 3 * Buffer.byteLength(line(1, 1, 1)); // the first pass ends between the two files
  for (let p = 0; p < 20; p++) seen.push(...collectUsage(agents, state, { home: h, now: NOW + p, budget }));
  assert.deepEqual(seen.filter((i) => i.role === 'subagent').map((i) => [i.name, i.input]), [['Scout', 8]]);
});

test('usage.json written before cursors were kept per file is read on: no reread, no double count', () => {
  const { h, file, agents } = session();
  fs.writeFileSync(file, line(1, 10, 1));
  const state = emptyState();
  collectUsage(agents, state, { home: h, now: NOW });
  const fk = `${A} ${file}`; // the old layout: no version, cursors and contributions under "<agent id> <path>"
  const old = JSON.parse(JSON.stringify({
    files: { [fk]: state.files[file] },
    keys: Object.fromEntries(Object.entries(state.keys).map(([k, e]) => [k, { at: e.at, by: { [fk]: e.by[file] } }])),
    dirty: [],
  }));
  fs.appendFileSync(file, line(2, 5, 5));
  const meter = { left: 1e6 };
  assert.deepEqual(total(collectUsage(agents, old, { home: h, now: NOW + 1, meter })), [['claude-opus-5-5', 15, 6, 0.000015]]);
  assert.equal(1e6 - meter.left, Buffer.byteLength(line(2, 5, 5))); // only the new line
});
