'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { adapterProblems, hostProblems, snapshotProblems } = require('./contract');

const adapter = (over = {}, traits = {}) => ({
  type: 'example', placeholders: ['thread_id'], settings: () => ({}), open: async () => ({}),
  traits: { can: [], describes: 'host', durable: true, sessions: 'host', reads: ['model'], idlePassMs: 15_000, ...traits }, ...over,
});
const host = (over = {}) => ({ id: 'env-1', observe: async () => ({ instances: [] }), channel: () => null, linkValues: () => ({}), fate: async () => ({}), ...over });
const instance = (over = {}) => ({ id: 't1', uid: null, kind: 'claude', name: 'Fix the build', cwd: '/home/alice/app', status: 'idle', session_id: 't1', workspace_id: 'p1', workspace_label: 'app', focused: null, tokens: [], ...over });

test('an adapter that keeps the contract has no problems', () => {
  assert.deepEqual(adapterProblems(adapter(), 'example'), []);
  assert.deepEqual(hostProblems(adapter(), host()), []);
  assert.deepEqual(snapshotProblems({ instances: [instance(), instance({ id: 't2', kind: null, name: null, status: null, session_id: null })], projects: [] }), []);
});

test('the module: type, traits the engine knows, placeholders, entry points', () => {
  const problems = (over, traits) => adapterProblems(adapter(over, traits), 'example');
  assert.match(problems({ type: 'Example' })[0], /type must be a lowercase id/);
  assert.deepEqual(adapterProblems(adapter(), 'other'), ['type "example" is listed as "other"']);
  assert.match(problems({}, { can: ['launch', 'fly'] })[0], /traits\.can must list each of launch, rename, relabel, close, sleep/);
  assert.match(problems({}, { can: ['close', 'close'] })[0], /at most once/);
  assert.match(problems({}, { describes: 'both' })[0], /describes must be "rostr" or "host"/);
  assert.match(problems({}, { durable: 'yes' })[0], /durable must be true or false/);
  assert.match(problems({}, { sessions: undefined })[0], /sessions must be "native" or "host"/);
  assert.match(problems({}, { reads: undefined })[0], /traits\.reads must list each of usage, model, effort at most once/);
  assert.match(problems({}, { reads: ['model', 'cost'] })[0], /traits\.reads must list each of/);
  assert.deepEqual(problems({}, { reads: ['usage', 'model'] }), ['traits.reads: usage is read from native sessions only']);
  assert.deepEqual(problems({}, { reads: [] }), []); // a host that says nothing of its agents' work
  assert.deepEqual(problems({}, { sessions: 'native', reads: ['model'] }), ['with native sessions rostr reads usage, model, effort: traits.reads must list them all']);
  assert.deepEqual(problems({}, { sessions: 'native', reads: ['effort', 'usage', 'model'] }), []);
  assert.match(problems({}, { idlePassMs: 10 })[0], /idlePassMs must be a whole number of milliseconds/);
  assert.match(problems({}, { match: 'instance' })[0], /traits\.match is not a trait the engine knows/);
  assert.match(problems({}, { can: ['rename'] })[0], /describes its agents is never asked to rename/);
  assert.match(problems({ placeholders: ['Thread'] })[0], /placeholders must be a list of names/);
  assert.deepEqual(problems({ settings: undefined, open: 1, stateDir: '/x' }), ['settings must be a function', 'open must be a function', 'stateDir must be a function when given']);
});

test('the open host: a method for each thing it can be asked and for nothing else; fate() exactly when it keeps a record', () => {
  const can = adapter({}, { can: ['launch', 'close', 'sleep'], describes: 'rostr' });
  assert.deepEqual(hostProblems(can, host({ launch() {}, close() {} })),
    ['can sleep but has no screens()', 'can sleep but has no quiet()', 'can sleep but has no sleep()', 'can sleep but has no wake()']);
  assert.deepEqual(hostProblems(adapter(), host({ close() {} })), ['has close() but cannot close']); // the engine would close with it
  assert.deepEqual(hostProblems(adapter(), host({ fate: undefined })), ['keeps a record but has no fate()']);
  assert.deepEqual(hostProblems(adapter({}, { durable: false }), host()), ['has fate() but keeps no record']);
  assert.deepEqual(hostProblems(adapter(), host({ id: '', observe: null, versions: { t3: 1 } })),
    ['id must say which host this is', 'observe must be a function', 'versions must be {name: text}']);
});

test('an observe() answer: neutral names, unique ids, the types the engine and server read', () => {
  assert.deepEqual(snapshotProblems({ threads: [] }), ['observe() must answer { instances: [...] }']);
  const one = (over) => snapshotProblems({ instances: [instance(over)] });
  assert.match(one({ id: 7 })[0], /id must be the host's own handle/);
  assert.match(snapshotProblems({ instances: [instance(), instance()] })[0], /instance "t1": listed twice/);
  assert.match(one({ cwd: 'app' })[0], /cwd must be an absolute folder/);
  assert.match(one({ focused: 'yes' })[0], /focused has the wrong type/);
  assert.match(one({ tokens: undefined })[0], /tokens must be a list/);
  assert.match(one({ kind: null })[0], /shows no agent, so it has no name, status or session/);
  assert.match(one({ status: null })[0], /an agent has a status/);
  assert.match(one({ owner: { pane: 'w1:p1' } })[0], /owner hints are instance, name, cwd/);
  assert.match(one({ pane_id: 'w1:p1' })[0], /pane_id is a host's own name/);
});
