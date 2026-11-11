'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { collectUsage, emptyState } = require('./index');
const { collectInference, inferenceAgents, MAX_NODES } = require('./inference');
const { buildReport } = require('../pass');

const T = '2026-10-06T22:00:00.000Z';
const jsonl = (...objects) => objects.map((o) => JSON.stringify(o) + '\n').join('');
const entry = (id, parentId, type, fields = {}) => ({ id, parentId, type, timestamp: T, ...fields });
const selection = (id, parent, model, role) => entry(id, parent, 'model_change', { model, ...(role && { role }) });
const response = (id, parent, model, extra = {}) => entry(id, parent, 'message', { message: { role: 'assistant', model, provider: 'custom', ...extra } });
function fixture(t, kind = 'omp') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-inference-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let file, session;
  if (kind === 'claude') {
    session = 'main-session';
    file = path.join(home, '.claude/projects/project', `${session}.jsonl`);
  } else if (kind === 'codex') {
    session = 'main-session';
    file = path.join(home, '.codex/sessions/2026/10/06', `rollout-time-${session}.jsonl`);
  } else {
    file = path.join(home, 'main.jsonl'); session = file;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const agent = { agent_id: 'alice', pane_id: 'p1', kind, session, cwd: home, env: {} };
  const state = emptyState();
  const scan = (options = {}) => collectInference([agent], state, { home, ...options }).alice?.inference ?? null;
  return { home, file, session, agent, state, scan };
}

test('OMP uses canonical default selection, raw response ids and independent auto/level evidence', (t) => {
  const { file, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'custom/vendor/model'), entry('e', 'm', 'thinking_level_change', { configured: 'auto', thinkingLevel: 'high' })));
  let value = scan();
  assert.deepEqual(value.model, { id: 'vendor/model', provider: 'custom', source: 'omp-selection', reported_at: T });
  assert.deepEqual(value.effort, { configured: 'auto', level: 'high', source: 'omp-thinking', reported_at: T });
  fs.appendFileSync(file, jsonl(selection('role', 'e', 'other/helper', 'smol'), selection('fall', 'role', 'other/fallback', 'fallback'), entry('helper', 'fall', 'model_usage', { model: 'helper', provider: 'other' })));
  assert.deepEqual(scan(), value);
  fs.appendFileSync(file, jsonl(response('r', 'fall', 'vendor/raw/model')));
  value = scan();
  assert.equal(value.model.id, 'vendor/raw/model');
  assert.equal(value.model.source, 'omp-response');
  assert.equal(value.effort.configured, 'auto');
  fs.appendFileSync(file, jsonl(entry('off', 'r', 'thinking_level_change', { thinkingLevel: 'off' })));
  assert.deepEqual(scan().effort, { configured: null, level: 'off', source: 'omp-thinking', reported_at: T });
  fs.appendFileSync(file, jsonl(entry('unknown', 'off', 'thinking_level_change', { thinkingLevel: null })));
  assert.equal(scan().effort, null);
});

test('OMP session-only temporary selection changes the idle primary without rewriting workload roles', (t) => {
  const { file, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('default', null, 'p/default', 'default'), selection('session-only', 'default', 'custom/sol', 'temporary'), selection('advisor', 'session-only', 'p/other', 'advisor')));
  assert.deepEqual(scan().model, { id: 'sol', provider: 'custom', source: 'omp-selection', reported_at: T });
});

test('OMP restores the appended parent branch and excludes helper and side-file evidence', (t) => {
  const { file, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('root', null, 'p/base'), entry('auto', 'root', 'thinking_level_change', { configured: 'auto', thinkingLevel: 'medium' }), selection('abandoned', 'auto', 'p/wrong'), entry('wrong-effort', 'abandoned', 'thinking_level_change', { thinkingLevel: 'xhigh' }), entry('branch', 'auto', 'message', { message: { role: 'user', content: 'private input' } })));
  fs.mkdirSync(file.slice(0, -6));
  fs.writeFileSync(path.join(file.slice(0, -6), '__advisor.helper.jsonl'), jsonl(selection('x', null, 'p/advisor')));
  assert.equal(scan().model.id, 'base');
  assert.equal(scan().effort.level, 'medium');
  fs.appendFileSync(file, jsonl(entry('helper', 'wrong-effort', 'model_usage', { model: 'wrong-helper' })));
  assert.equal(scan().model.id, 'base');
  fs.appendFileSync(file, jsonl(entry('new-root', null, 'message', { message: { role: 'user' } })));
  assert.equal(scan(), null);
});

test('a delayed older OMP response cannot undo a newer explicit selection', (t) => {
  const { file, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/new'), response('old', 'm', 'old', { timestamp: Date.parse(T) - 1000 })));
  assert.equal(scan().model.id, 'new');
  assert.equal(scan().model.source, 'omp-selection');
});

test('old branches outside the bounded cache recover incrementally without carrying the abandoned snapshot', (t) => {
  const { file, scan, state } = fixture(t);
  const lines = [selection('root', null, 'p/default'), selection('temporary', 'root', 'p/original', 'temporary'), entry('auto', 'temporary', 'thinking_level_change', { configured: 'auto', thinkingLevel: 'high' })];
  let parent = 'auto';
  for (let i = 0; i < MAX_NODES + 30; i++) { lines.push(entry(`n${i}`, parent, 'message', { message: { role: 'user' } })); parent = `n${i}`; }
  lines.push(selection('wrong', parent, 'p/abandoned'));
  fs.writeFileSync(file, jsonl(...lines));
  assert.equal(scan().model.id, 'abandoned');
  fs.appendFileSync(file, jsonl(entry('branch', 'auto', 'message', { message: { role: 'user' } })));
  let value = scan({ budget: 512 });
  assert.equal(value, null);
  let passes = 0;
  while (!value && passes++ < 300) value = scan({ budget: 512 });
  assert.ok(passes > 1);
  assert.equal(value.model.id, 'original');
  assert.equal(value.effort.configured, 'auto');
  assert.equal(value.effort.level, 'high');
  assert.ok(state.inference.alice.x.nodes.length <= MAX_NODES);
  assert.ok(!JSON.stringify(state.inference).includes('content'));
});

test('Claude consumes top-level effort and response metadata, not sidechain or previous effort defaults', (t) => {
  const { file, scan } = fixture(t, 'claude');
  fs.writeFileSync(file, jsonl({ type: 'assistant', timestamp: T, effort: 'medium', message: { model: 'claude-raw', usage: { input_tokens: 1 } } }, { type: 'assistant', timestamp: T, isSidechain: true, effort: 'max', message: { model: 'subagent' } }));
  let value = scan();
  assert.deepEqual(value.model, { id: 'claude-raw', provider: null, source: 'claude-response', reported_at: T });
  assert.deepEqual(value.effort, { configured: null, level: 'medium', source: 'claude-response', reported_at: T });
  fs.appendFileSync(file, jsonl({ type: 'assistant', timestamp: 'invalid', message: { model: 'older-format' } }));
  value = scan();
  assert.equal(value.effort, null);
  assert.equal(value.model.reported_at, null);
});

test('Codex provider-only session and fresh turn contexts preserve custom providers and clear absent effort', (t) => {
  const { file, scan } = fixture(t, 'codex');
  fs.writeFileSync(file, jsonl({ type: 'session_meta', timestamp: T, payload: { model_provider: 'custom-provider' } }));
  assert.deepEqual(scan(), { model: { id: null, provider: 'custom-provider', source: 'codex-session', reported_at: T }, effort: null });
  fs.appendFileSync(file, jsonl({ type: 'turn_context', timestamp: T, payload: { model: 'raw/model', effort: 'high' } }));
  assert.deepEqual(scan().effort, { configured: null, level: 'high', source: 'codex-turn', reported_at: T });
  assert.equal(scan().model.provider, 'custom-provider');
  fs.appendFileSync(file, jsonl({ type: 'turn_context', timestamp: T, payload: { model: 'next-model' } }));
  assert.equal(scan().effort, null);
  assert.equal(scan().model.id, 'next-model');
});

test('idle upgrade bootstraps independent cursors without recounting usage or changing its pending totals', (t) => {
  const { file, home, agent, state, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/model'), response('r', 'm', 'model', { usage: { input: 7, output: 2 } })));
  const first = collectUsage([agent], state, { home });
  assert.equal(first[0].input, 7);
  const usageBefore = JSON.stringify({ files: state.files, keys: state.keys, dirty: state.dirty });
  assert.equal(scan().model.id, 'model');
  assert.equal(JSON.stringify({ files: state.files, keys: state.keys, dirty: state.dirty }), usageBefore);
  assert.deepEqual(collectUsage([agent], state, { home }), []);
  const resumed = JSON.parse(JSON.stringify(state));
  const meter = { left: 0 };
  assert.equal(collectInference([agent], resumed, { home, meter }).alice.inference.model.id, 'model');
  assert.equal(meter.left, 0);
});

test('partial lines, malformed records, truncation, replacement and temporary absence are safe', (t) => {
  const { file, scan } = fixture(t);
  const initial = jsonl(selection('m', null, 'p/first'));
  fs.writeFileSync(file, initial.slice(0, -1));
  assert.equal(scan(), null);
  fs.appendFileSync(file, '\n{broken}\nnull\n[]\n7\n');
  assert.equal(scan().model.id, 'first');
  fs.writeFileSync(file, jsonl(selection('n', null, 'p/x')));
  assert.equal(scan().model.id, 'x');
  fs.writeFileSync(`${file}.new`, jsonl(selection('replacement', null, 'p/replaced')));
  fs.renameSync(`${file}.new`, file);
  assert.equal(scan().model.id, 'replaced');
  fs.renameSync(file, `${file}.away`);
  assert.equal(scan(), null);
  fs.renameSync(`${file}.away`, file);
  assert.equal(scan().model.id, 'replaced');
});

test('bounded catch-up withholds historical snapshots and never uploads skipped content', (t) => {
  const { file, scan, state } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('start', null, 'p/old'), ...Array.from({ length: 30 }, (_, i) => entry(`n${i}`, i ? `n${i - 1}` : 'start', 'message', { message: { role: 'user', content: 'secret transcript' } })), selection('end', null, 'p/final')));
  const meter = { left: 512 };
  assert.equal(scan({ budget: 512, meter }), null);
  assert.ok(meter.left >= 0 && meter.left < 512);
  let value;
  for (let i = 0; i < 100 && !value; i++) value = scan({ budget: 512 });
  assert.equal(value.model.id, 'final');
  assert.ok(!JSON.stringify(state.inference).includes('secret transcript'));
  fs.appendFileSync(file, jsonl({ type: 'message', id: 'huge', parentId: 'end', message: { role: 'user', content: 's'.repeat(2000) } }, selection('recover', null, 'p/after-large')));
  value = null;
  for (let i = 0; i < 20 && !value; i++) value = scan({ budget: 512 });
  assert.equal(value.model.id, 'after-large');
});

test('inference requires the live bound kind/session, never desired session or newest cwd fallback', (t) => {
  const { file, home, state } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/model')));
  const desired = [{ id: 'alice', kind: 'omp', session_id: file, cwd: home, env: {} }];
  const bindings = { alice: { pane_id: 'p1' } };
  const pane = { pane_id: 'p1', kind: 'omp', session_id: file, agent_name: 'alice', agent_status: 'idle' };
  const agents = inferenceAgents(desired, bindings, [pane]);
  const inference = collectInference(agents, state, { home });
  const report = (observed, metadata = inference) => buildReport({ observed, bindings, inference: metadata, conflicts: [], pending: { sessions: {}, results: [] }, herdr: { session: 'default', socketPath: '/tmp/example.sock' }, node: { name: 'workstation' } });
  assert.equal(report([pane]).instances[0].inference.model.id, 'model');
  assert.equal(report([{ ...pane, session_id: null }]).instances[0].inference, null);
  assert.equal(report([{ ...pane, kind: 'claude' }]).instances[0].inference, null);
  assert.equal(report([{ ...pane, session_id: '/other.jsonl' }]).instances[0].inference, null);
  for (const observed of [[{ ...pane, session_id: null }], [{ ...pane, kind: 'claude' }], []]) {
    assert.deepEqual(inferenceAgents(desired, bindings, observed).map((a) => [a.agent_id, a.session]), [['alice', null]]);
    assert.deepEqual(collectInference(inferenceAgents(desired, bindings, observed), state, { home }), {});
  }
  assert.deepEqual(inferenceAgents(desired, {}, [pane]), []);
  assert.equal(report([{ ...pane, session_id: file }], {}).instances[0].inference, null);
});

test('session and pane switches discard metadata, including across persisted node restarts', (t) => {
  const { file, home, agent, state, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('first', null, 'p/previous')));
  assert.equal(scan().model.id, 'previous');
  const other = path.join(home, 'other.jsonl');
  fs.writeFileSync(other, jsonl(entry('empty', null, 'message', { message: { role: 'user' } })));
  agent.session = other;
  assert.equal(scan(), null);
  fs.appendFileSync(other, jsonl(selection('new', 'empty', 'p/new-session')));
  assert.equal(scan().model.id, 'new-session');
  const resumed = JSON.parse(JSON.stringify(state));
  assert.equal(collectInference([agent], resumed, { home }).alice.inference.model.id, 'new-session');
  agent.pane_id = 'p2';
  assert.equal(collectInference([agent], resumed, { home, budget: 0 }).alice, undefined);
  assert.equal(collectInference([agent], resumed, { home }).alice.inference.model.id, 'new-session');
});

test('bounded backwards recovery finds an eligible response behind a delayed older response', (t) => {
  const { file, scan, state, home, agent } = fixture(t);
  const lines = [
    selection('selected', null, 'p/selection'),
    response('good', 'selected', 'actual', { timestamp: Date.parse(T) + 1000 }),
    response('delayed', 'good', 'stale', { timestamp: Date.parse(T) - 1000 }),
  ];
  let parent = 'delayed';
  for (let i = 0; i < MAX_NODES + 10; i++) { lines.push(entry(`filler-${i}`, parent, 'message', { message: { role: 'user' } })); parent = `filler-${i}`; }
  lines.push(selection('abandoned', parent, 'p/wrong'));
  fs.writeFileSync(file, jsonl(...lines));
  assert.equal(scan().model.id, 'wrong');
  fs.appendFileSync(file, jsonl(entry('branch', 'delayed', 'message', { message: { role: 'user' } })));
  let value = scan({ budget: 512 });
  assert.equal(value, null);
  // Recovery itself survives a node restart; no raw fragment or full graph is required.
  const resumed = JSON.parse(JSON.stringify(state));
  for (let i = 0; i < 300 && !value; i++) value = collectInference([agent], resumed, { home, budget: 512 }).alice?.inference;
  assert.equal(value.model.id, 'actual');
  assert.equal(value.model.source, 'omp-response');
});

test('usage and inference share one meter and metadata bootstrap cannot disturb unfinished usage totals', (t) => {
  const { file, home, agent, state } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/model'), ...Array.from({ length: 20 }, (_, i) => response(`r${i}`, i ? `r${i - 1}` : 'm', 'model', { usage: { input: 1, output: 1 } }))));
  const meter = { left: 512 };
  assert.deepEqual(collectUsage([agent], state, { home, budget: 512, meter }), []);
  assert.equal(meter.left, 0);
  const before = JSON.stringify({ files: state.files, keys: state.keys, dirty: state.dirty });
  assert.deepEqual(collectInference([agent], state, { home, budget: 512, meter }), {});
  assert.equal(meter.left, 0);
  collectInference([agent], state, { home });
  assert.equal(JSON.stringify({ files: state.files, keys: state.keys, dirty: state.dirty }), before);
  const complete = collectUsage([agent], state, { home });
  assert.equal(complete[0].input, 20);
});

// A selection and an effort at the root, a chain longer than the cache, then an abandoned selection:
// an entry appended under `auto` has to find its model by walking the file backwards.
function deepSession(file) {
  const lines = [selection('root', null, 'p/default'), selection('temporary', 'root', 'p/original', 'temporary'), entry('auto', 'temporary', 'thinking_level_change', { configured: 'auto', thinkingLevel: 'high' })];
  let parent = 'auto';
  for (let i = 0; i < MAX_NODES + 30; i++) { lines.push(entry(`n${i}`, parent, 'message', { message: { role: 'user' } })); parent = `n${i}`; }
  lines.push(selection('wrong', parent, 'p/abandoned'));
  fs.writeFileSync(file, jsonl(...lines));
  return jsonl(entry('branch', 'auto', 'message', { message: { role: 'user' } }));
}

test('a backwards read that starts on a newline does not hang the walk', (t) => {
  const { file, home, agent, state, scan } = fixture(t);
  const branch = deepSession(file);
  assert.equal(scan().model.id, 'abandoned');
  fs.appendFileSync(file, branch);
  // The new line is read first; what is then left of the budget reaches back exactly to the newline before it.
  const budget = 2 * Buffer.byteLength(branch) + 1;
  // In a child process: the failure is an endless loop inside one pass, which only a kill can end.
  const script = `const { collectInference } = require(${JSON.stringify(require.resolve('./inference'))});
    const { state, agent, home, budget } = JSON.parse(process.argv[1]);
    let value = null;
    for (let pass = 0; pass < 2000 && !value; pass++) value = collectInference([agent], state, { home, budget }).alice?.inference;
    console.log(value?.model.id);`;
  const child = spawnSync(process.execPath, ['-e', script, JSON.stringify({ state, agent, home, budget })], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.signal, null, 'the walk never returned');
  assert.equal(child.stdout.trim(), 'original', child.stderr);
});

test('the walk back goes on when every pass has less budget left than one line needs', (t) => {
  const { file, scan } = fixture(t);
  const branch = deepSession(file);
  assert.equal(scan().model.id, 'abandoned');
  fs.appendFileSync(file, branch);
  let value = null;
  for (let pass = 0; pass < 1000 && !value; pass++) value = scan({ budget: 512, meter: { left: 100 } }); // usage took the rest
  assert.equal(value?.model.id, 'original');
});

test('an oversized record is skipped although the pass budget was partly used', (t) => {
  const { file, scan, state } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('start', null, 'p/old'), { type: 'message', id: 'huge', parentId: 'start', message: { role: 'user', content: 's'.repeat(2000) } }, selection('after', null, 'p/after-large')));
  let value = null;
  for (let pass = 0; pass < 50 && !value; pass++) value = scan({ budget: 512, meter: { left: 511 } });
  assert.equal(value?.model.id, 'after-large');
  assert.ok(!JSON.stringify(state.inference).includes('sss'));
});

test('a Claude API-error line (model <synthetic>) does not become the reported model', (t) => {
  const { file, scan } = fixture(t, 'claude');
  fs.writeFileSync(file, jsonl({ type: 'assistant', timestamp: T, effort: 'medium', message: { model: 'claude-raw' } }));
  assert.equal(scan().model.id, 'claude-raw');
  fs.appendFileSync(file, jsonl({ type: 'assistant', timestamp: T, message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } }));
  const value = scan();
  assert.equal(value.model.id, 'claude-raw');
  assert.equal(value.effort.level, 'medium');
});

test('a line still being written does not withdraw what was last reported', (t) => {
  const { file, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/first')));
  assert.equal(scan().model.id, 'first');
  const next = jsonl(selection('n', 'm', 'p/second'));
  fs.appendFileSync(file, next.slice(0, 20));
  assert.equal(scan().model.id, 'first');
  fs.appendFileSync(file, next.slice(20));
  assert.equal(scan().model.id, 'second');
});

test('a pass without a live session keeps the cursor for its return; an agent that left the list loses it', (t) => {
  const { file, home, agent, state } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/model')));
  const size = fs.statSync(file).size;
  const pass = (agents) => { // → [reported model, bytes read]
    const meter = { left: 1e6 };
    const reported = collectInference(agents, state, { home, meter });
    return [reported.alice?.inference.model.id ?? null, 1e6 - meter.left];
  };
  assert.deepEqual(pass([agent]), ['model', size]);
  assert.deepEqual(pass([{ ...agent, session: null }]), [null, 0]); // the agent exited, or herdr is restarting
  assert.deepEqual(pass([agent]), ['model', 0]);                     // the same session again: nothing is read twice
  assert.deepEqual(pass([]), [null, 0]);                             // no longer this node's agent
  assert.deepEqual(pass([agent]), ['model', size]);
});

test('a referenced session file that is not there is unknown, not an error logged every pass', (t) => {
  const { home, agent, state } = fixture(t);
  const logs = [];
  for (let pass = 0; pass < 3; pass++) assert.deepEqual(collectInference([agent], state, { home, log: (m) => logs.push(m) }), {});
  assert.deepEqual(logs, []);
});

test('a large session does not keep the agents after it waiting for their turn', (t) => {
  const { file, home, agent, state } = fixture(t);
  deepSession(file);
  const small = path.join(home, 'small.jsonl');
  fs.writeFileSync(small, jsonl(selection('m', null, 'p/small')));
  const agents = [agent, { ...agent, agent_id: 'bob', pane_id: 'p2', session: small }];
  let reported = {};
  for (let pass = 0; pass < 3; pass++) reported = collectInference(agents, state, { home, budget: 512 });
  assert.equal(reported.bob?.inference.model.id, 'small');
  for (let pass = 3; pass < 300 && !reported.alice; pass++) reported = collectInference(agents, state, { home, budget: 512 });
  assert.equal(reported.alice?.inference.model.id, 'abandoned');
  assert.equal(reported.bob.inference.model.id, 'small');
});

test('the cache of recent entries stays small in usage.json', (t) => {
  const { file, scan, state } = fixture(t);
  const lines = [selection('root', null, 'p/model'), entry('auto', 'root', 'thinking_level_change', { configured: 'auto', thinkingLevel: 'high' })];
  let parent = 'auto';
  for (let i = 0; i < 2 * MAX_NODES; i++) { // a busy session: every second entry is a response with its own time
    lines.push(i % 2 ? response(`n${i}`, parent, 'model', { timestamp: Date.parse(T) + i * 1000 }) : entry(`n${i}`, parent, 'message', { message: { role: 'user' } }));
    parent = `n${i}`;
  }
  fs.writeFileSync(file, jsonl(...lines));
  assert.equal(scan().model.source, 'omp-response');
  assert.equal(scan().effort.level, 'high');
  const bytes = JSON.stringify(state.inference.alice).length;
  assert.ok(bytes < 32_000, `${bytes} bytes`); // a whole snapshot per cached entry was 140 KB
});

test('state written by the previous version keeps its cursor and its cached entries', (t) => {
  const { file, home, agent, state, scan } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('root', null, 'p/base'), entry('auto', 'root', 'thinking_level_change', { configured: 'auto', thinkingLevel: 'medium' }), selection('wrong', 'auto', 'p/wrong')));
  assert.equal(scan().model.id, 'wrong');
  const f = state.inference.alice; // as version 1 wrote it: a whole snapshot per cached entry
  const at = (i) => f.x.seen[i] ?? null;
  f.x.nodes = f.x.nodes.map((n) => [n[0], n.length > 1 ? { model: at(n[1]), effort: at(n[2]), selection: at(n[3]) } : null]);
  delete f.x.seen;
  f.version = 1;
  const old = JSON.parse(JSON.stringify(state));
  const branch = jsonl(entry('branch', 'auto', 'message', { message: { role: 'user' } }));
  fs.appendFileSync(file, branch);
  const meter = { left: 1e6 };
  const value = collectInference([agent], old, { home, meter }).alice.inference;
  assert.equal(value.model.id, 'base');
  assert.equal(value.effort.level, 'medium');
  assert.equal(1e6 - meter.left, Buffer.byteLength(branch)); // only the new line: no reread, no walk back
});

test('a pass that reads nothing leaves usage.json as it was', (t) => {
  const { file, home, agent, state } = fixture(t);
  fs.writeFileSync(file, jsonl(selection('m', null, 'p/model'), response('r', 'm', 'model', { usage: { input: 7, output: 2 } })));
  const pass = (now) => {
    collectUsage([agent], state, { home, now });
    collectInference([agent], state, { home, now });
    return JSON.stringify(state);
  };
  const now = Date.now();
  const written = pass(now);
  assert.equal(pass(now + 10_000), written);
  assert.equal(pass(now + 20_000), written);
});
