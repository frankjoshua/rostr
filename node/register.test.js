const test = require('node:test');
const assert = require('node:assert/strict');
const { agentChanges, ownerOf } = require('./register');
const { retiring, released } = require('./ends');

// What a host's adapter says about whose worker an instance's agent is (herdr: a linked worktree whose label names
// CTO, in the repo whose main checkout is /src/app; see node/hosts/herdr/observe.test.js for how it gets there).
const register = { space: 'personal', profiles: { omp: 'omp', claude: 'cl' }, paths: [] };
const CTO = { id: 'a-cto', name: 'CTO', space_slug: 'work', kind: 'omp', cwd: '/agents/cto', reports_to: null };
const row = (over) => ({ ...CTO, ...over });
const inst = (over) => ({ id: 'w8:p1', workspace_id: 'w8', workspace_label: 'CTO-68', owner: { name: 'CTO' }, cwd: '/w/a',
  kind: 'omp', name: null, status: 'idle', session_id: 'S1', ...over });
const plain = (over) => inst({ id: 'w2:p1', workspace_id: 'w2', workspace_label: 'notes', owner: undefined, cwd: '/home/alice/notes', ...over });
const run = (over) => {
  const all = over.all ?? over.agents ?? [CTO];
  return agentChanges({ register, agents: all, all, observed: [inst()], matches: {}, ...over });
};
const fields = (c) => [c.name, c.space, c.reports_to];
const gone = { at: 1, reason: 'worktree_removed' };

test('an untracked agent whose host names the agent it works for is registered, reporting to that agent in its space', () => {
  assert.deepEqual(run({}).changes, [{
    op: 'register', instance_id: 'w8:p1', name: 'CTO-68', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'CTO-68', session_id: 'S1', reports_to: 'a-cto',
  }]);
  assert.equal(run({ observed: [inst({ kind: 'claude', session_id: null })] }).changes[0].profile, 'cl');
  assert.equal(run({ observed: [inst({ kind: 'claude', session_id: null })] }).changes[0].session_id, null);
});

test('an untracked agent with no owner hint goes to register.space with no manager, even when its label would name one', () => {
  assert.deepEqual(run({ observed: [plain()] }).changes, [{
    op: 'register', instance_id: 'w2:p1', name: 'notes', space: 'personal', kind: 'omp', cwd: '/home/alice/notes', profile: 'omp',
    workspace_label: 'notes', session_id: 'S1', reports_to: null,
  }]);
  assert.deepEqual(fields(run({ observed: [plain({ workspace_label: 'CTO-68' })] }).changes[0]), ['CTO-68', 'personal', null]);
});

test("name: the host's name for the instance, else the workspace label, else the folder name", () => {
  assert.equal(run({ observed: [plain({ name: 'scribe' })] }).changes[0].name, 'scribe');
  assert.equal(run({ observed: [plain()] }).changes[0].name, 'notes');
  assert.equal(run({ observed: [plain({ workspace_label: null, cwd: '/home/alice/src/app' })] }).changes[0].name, 'app');
  assert.equal(run({ observed: [inst({ name: 'scribe' })] }).changes[0].name, 'scribe'); // a worker too
});

test('owner by name: case-insensitive; no match or several matches → register.space, no manager', () => {
  assert.equal(run({ agents: [row({ name: 'cto' })] }).changes[0].reports_to, 'a-cto');
  assert.deepEqual(fields(run({ agents: [row({ name: 'CFO' })] }).changes[0]), ['CTO-68', 'personal', null]);
  assert.deepEqual(fields(run({ agents: [row(), row({ id: 'a-cto2', name: 'cto', space_slug: 'other' })] }).changes[0]), ['CTO-68', 'personal', null]);
  assert.deepEqual(fields(run({ observed: [inst({ workspace_label: null, owner: undefined })] }).changes[0]), ['a', 'personal', null]); // named after its folder
});

test('owner by folder: when no name resolves, the single runnable agent in that folder', () => {
  const APP = row({ id: 'a-app', name: 'app', space_slug: 'work', cwd: '/src/app/' }); // cwd compared path-normalised
  const go = (over) => agentChanges({ register, agents: [CTO, APP], all: [CTO, APP], observed: [inst()], matches: {}, ...over }).changes;
  const feature = inst({ workspace_label: 'feature', owner: { cwd: '/src/app' } });
  assert.deepEqual(go({ observed: [feature] }), [{
    op: 'register', instance_id: 'w8:p1', name: 'feature', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'feature', session_id: 'S1', reports_to: 'a-app',
  }]);
  assert.equal(go({ observed: [inst({ owner: { name: 'CTO', cwd: '/src/app' } })] })[0].reports_to, 'a-cto'); // the name comes first
  assert.equal(go({ observed: [inst({ owner: { name: 'CFO', cwd: '/src/app' } })] })[0].reports_to, 'a-app'); // names no agent: the folder
  assert.equal(go({ observed: [inst({ workspace_label: 'feature', owner: undefined })] })[0].reports_to, null); // no hint
  assert.equal(go({ observed: [inst({ owner: { cwd: '/src/other' } })] })[0].reports_to, null);              // no agent in that folder
  const twin = row({ id: 'a-app2', name: 'app2', cwd: '/src/app' });
  assert.equal(go({ agents: [CTO, APP, twin], all: [CTO, APP, twin], observed: [feature] })[0].reports_to, null); // two candidates
  assert.equal(go({ agents: [CTO], all: [CTO, APP], observed: [feature] })[0].reports_to, null); // that agent is not runnable here
});

test('owner by instance: the agent bound to the instance the host names, before any name or folder', () => {
  const boundTo = new Map([['T1', 'a-cto']]);
  const APP = row({ id: 'a-app', name: 'app', cwd: '/src/app' });
  assert.equal(ownerOf({ instance: 'T1', name: 'app', cwd: '/src/app' }, [CTO, APP], boundTo), CTO);
  assert.equal(ownerOf({ instance: 'T9', name: 'app' }, [CTO, APP], boundTo), APP); // bound to no one: the next hint
  assert.equal(ownerOf({ instance: 'T9' }, [CTO, APP], boundTo), null);
  assert.equal(ownerOf(undefined, [CTO], boundTo), null);
  // a subagent thread of a bound thread is registered as its worker
  const sub = inst({ id: 'T2', owner: { instance: 'T1' }, workspace_label: 'app' });
  assert.deepEqual(fields(run({ observed: [inst({ id: 'T1', owner: undefined }), sub], matches: { 'a-cto': 'T1' } }).changes[0]), ['app', 'work', 'a-cto']);
});

test('space: the longest register.paths prefix the folder is under, else register.space; a manager\'s space wins', () => {
  const paths = [['/home/alice/work/app', 'app'], ['/home/alice/work', 'work']]; // as node/config.js sorts them
  const space = (cwd, over = {}) => run({ register: { ...register, paths }, observed: [plain({ cwd, ...over })] }).changes[0].space;
  assert.equal(space('/home/alice/work/app/src'), 'app');
  assert.equal(space('/home/alice/work/app'), 'app');
  assert.equal(space('/home/alice/work/api'), 'work');
  assert.equal(space('/home/alice/workshop'), 'personal'); // shares a prefix, is not under it
  assert.equal(space('/home/alice/notes'), 'personal');
  assert.equal(space('/home/alice/work/api', { owner: { name: 'CTO' } }), 'work'); // CTO's own space
});

test('several agents in one folder, with or without sessions, each produce a register item (the server names them name, name-2)', () => {
  const observed = [inst(), inst({ id: 'w8:p2', kind: 'claude', session_id: 'S2' })];
  assert.deepEqual(run({ observed }).changes.map((c) => [c.op, c.instance_id, c.name, c.profile, c.session_id, c.reports_to]),
    [['register', 'w8:p1', 'CTO-68', 'omp', 'S1', 'a-cto'], ['register', 'w8:p2', 'CTO-68', 'cl', 'S2', 'a-cto']]);
  const quiet = [plain({ session_id: null }), plain({ id: 'w2:p2', session_id: null })];
  assert.deepEqual(run({ observed: quiet }).changes.map((c) => [c.instance_id, c.name, c.session_id]), [['w2:p1', 'notes', null], ['w2:p2', 'notes', null]]);
});

test('a plain shell, a missing profile, a held instance or register off is skipped; a host may say what profile it runs', () => {
  assert.deepEqual(run({ observed: [inst({ kind: null, status: null })] }).changes, []);
  const r = run({ observed: [plain({ kind: 'codex' })] });
  assert.deepEqual([r.changes, [...r.missingProfiles]], [[], ['codex']]);
  assert.equal(run({ observed: [plain({ kind: 'codex', profile: 'codex-main' })] }).changes[0].profile, 'codex-main');
  assert.equal(run({ observed: [plain({ profile: 'omp-main' })] }).changes[0].profile, 'omp'); // the node's own for the kind first
  assert.deepEqual(run({ held: new Set(['w8:p1']) }).changes, []); // bound to a refused or retiring agent, or in a conflict
  assert.deepEqual(agentChanges({ register: null, agents: [CTO], all: [CTO], observed: [inst(), plain()], matches: {} }).changes, []);
});

test('a bound agent is not registered again; a worker is linked only while its reports_to is null, never to itself', () => {
  const W = row({ id: 'a-w', name: 'CTO-68', cwd: '/w/a' });
  const matches = { 'a-w': 'w8:p1' };
  assert.deepEqual(run({ agents: [CTO, W], matches }).changes, [{ op: 'link', agent_id: 'a-w', reports_to: 'a-cto' }]);
  assert.deepEqual(run({ agents: [CTO, { ...W, reports_to: 'p-someone' }], matches }).changes, []); // a manual link stays
  assert.deepEqual(run({ agents: [CTO, { ...W, reports_to: undefined }], matches }).changes, []);    // a server without reports_to
  assert.deepEqual(run({ agents: [CTO], matches: { 'a-cto': 'w8:p1' } }).changes, []);                // the manager itself
  assert.deepEqual(run({ agents: [CTO, W], matches: { 'a-w': 'w2:p1' }, observed: [plain({ workspace_label: 'CTO-68' })] }).changes, []); // no hint
  // an exited bound agent (plain shell) is still bound: no register, a link while reports_to is null
  assert.deepEqual(run({ agents: [CTO, W], matches, observed: [inst({ kind: null })] }).changes.map((c) => c.op), ['link']);
  // links belong to [register]: off, a bound worker is left as it is
  assert.deepEqual(run({ register: null, agents: [CTO, W], matches }).changes, []);
});

test('pending items stop once desired shows the result', () => {
  assert.equal(run({}).changes.length, 1);
  // the server registered and bound the instance: reconcile matches it, reports_to is set
  const W = row({ id: 'a-w', name: 'CTO-68', cwd: '/w/a', reports_to: 'p-cto' });
  assert.deepEqual(run({ agents: [CTO, W], matches: { 'a-w': 'w8:p1' } }).changes, []);
  // retire: once the agent is gone from desired, nothing is repeated
  const ended = { 'a-w': { instance_id: 'w8:p1', cause: 'owner', reason: 'closed' } };
  assert.equal(agentChanges({ register, agents: [], all: [W], observed: [], matches: {}, removed: { '/w/a': gone } }).changes.length, 1);
  assert.deepEqual(agentChanges({ register, agents: [], all: [], observed: [], matches: {}, removed: { '/w/a': gone } }).changes, []);
  assert.equal(agentChanges({ register, agents: [], all: [W], observed: [], matches: {}, ended }).changes.length, 1);
  assert.deepEqual(agentChanges({ register, agents: [], all: [], observed: [], matches: {}, ended }).changes, []);
});

test('retire: agents whose cwd is the removed path or under it, not a sibling sharing its prefix', () => {
  const all = [row({ id: 'a', cwd: '/w/a' }), row({ id: 'b', cwd: '/w/a/sub' }), row({ id: 'c', cwd: '/w/ab' }), row({ id: 'd', cwd: '/w' })];
  assert.deepEqual(retiring(all, { '/w/a': gone }), { a: '/w/a', b: '/w/a' });
  const { changes } = agentChanges({ register: null, agents: [], all, observed: [], matches: {}, removed: { '/w/a': gone } });
  assert.deepEqual(changes, [
    { op: 'retire', agent_id: 'a', cause: 'owner', reason: 'worktree_removed', path: '/w/a' },
    { op: 'retire', agent_id: 'b', cause: 'owner', reason: 'worktree_removed', path: '/w/a' },
  ]);
  // an instance still showing a folder under a removed path is never registered: it would be retired next
  assert.deepEqual(run({ removed: { '/w/a': gone } }).changes, []);
  assert.deepEqual(run({ removed: { '/w/a': gone }, observed: [inst({ cwd: '/w/a/sub' })] }).changes, []);
  assert.equal(run({ removed: { '/w/a': gone }, observed: [inst({ cwd: '/w/ab' })] }).changes.length, 1);
});

test('retire: an agent whose instance its owner closed, or whose program ended, with the instance, register on or off', () => {
  const end = (cause, reason) => ({ 'a-cto': { instance_id: 'w1:p1', cause, reason, at: 5 } });
  assert.deepEqual(agentChanges({ register: null, agents: [], all: [CTO], observed: [], matches: {}, ended: end('owner', 'closed') }).changes,
    [{ op: 'retire', agent_id: 'a-cto', cause: 'owner', reason: 'closed', instance_id: 'w1:p1' }]);
  assert.deepEqual(agentChanges({ register: null, agents: [], all: [CTO], observed: [], matches: {}, ended: end('program', 'exited') }).changes,
    [{ op: 'retire', agent_id: 'a-cto', cause: 'program', reason: 'exited', instance_id: 'w1:p1' }]);
  assert.deepEqual(agentChanges({ register, agents: [], all: [CTO], observed: [], matches: {}, ended: end('owner', 'settled') }).changes,
    [{ op: 'retire', agent_id: 'a-cto', cause: 'owner', reason: 'settled', instance_id: 'w1:p1' }]); // a recorded end, in the host's word
});

test('after an exit: the instance is not registered while the old program is gone; a program started there again is a new agent', () => {
  const S = row({ id: 'a-solo', name: 'notes', cwd: '/home/alice/notes', relaunch_on_exit: false });
  const ended = { 'a-solo': { instance_id: 'w2:p1', cause: 'program', reason: 'exited', at: 5 } };
  const shell = plain({ uid: 't1', kind: null, status: null, session_id: null });
  // pending: the agent is left out of reconcile (unmatched), its instance held while desired still binds it there
  const pending = agentChanges({ register, agents: [CTO], all: [CTO, S], observed: [plain({ uid: 't1' })], matches: {}, held: new Set(['w2:p1']), ended });
  assert.deepEqual(pending.changes, [{ op: 'retire', agent_id: 'a-solo', cause: 'program', reason: 'exited', instance_id: 'w2:p1' }]);
  // retired: the bindings dropped it when it left reconcile, so its instance is not let go
  assert.deepEqual(released({}, { bindings: {}, agents: [CTO], observed: [shell] }), {});
  assert.deepEqual(agentChanges({ register, agents: [CTO], all: [CTO], observed: [shell], matches: {} }).changes, []);
  const again = plain({ uid: 't1', session_id: 'S2' });
  assert.deepEqual(released({}, { bindings: {}, agents: [CTO], observed: [again] }), {});
  assert.deepEqual(agentChanges({ register, agents: [CTO], all: [CTO], observed: [again], matches: {} }).changes.map((c) => [c.op, c.instance_id, c.session_id]),
    [['register', 'w2:p1', 'S2']]);
});

test('expiry intent blocks stale generic retire changes and registration of its held instance', () => {
  const result = run({
    ignored: new Set([CTO.id]), held: new Set(['w8:p1']),
    removed: { '/agents/cto': gone }, ended: { [CTO.id]: { instance_id: 'w8:p1', cause: 'owner', reason: 'closed' } },
  });
  assert.deepEqual(result.changes, []);
});

test('describes host: a bound agent takes its name, kind, folder, profile and label from its instance; nothing when they agree', () => {
  const T = row({ id: 'a-t', name: 'New thread', kind: 'claude', cwd: '/src/app', profile: 'claudeAgent', workspace_label: 'app' });
  const thread = (over) => ({ id: 'T1', session_id: 'T1', kind: 'claude', name: 'New thread', cwd: '/src/app', profile: 'claudeAgent', workspace_label: 'app', status: 'idle', ...over });
  const go = (over, more = {}) => agentChanges({ register: null, describes: 'host', agents: [T], all: [T], observed: [thread(over)], matches: { 'a-t': 'T1' }, ...more }).changes;
  assert.deepEqual(go({}), []);
  assert.deepEqual(go({ name: '  Fix the flaky test ' }), [{ op: 'describe', agent_id: 'a-t', name: 'Fix the flaky test' }]);
  assert.deepEqual(go({ kind: 'codex', profile: 'codex', cwd: '/wt/fix' }), [{ op: 'describe', agent_id: 'a-t', kind: 'codex', cwd: '/wt/fix', profile: 'codex' }]);
  assert.deepEqual(go({ workspace_label: 'App (renamed)' }), [{ op: 'describe', agent_id: 'a-t', workspace_label: 'App (renamed)' }]);
  // compared as the server stores it: a title longer than a name is the same name once cut, so nothing repeats
  const long = 'x'.repeat(80);
  assert.deepEqual(go({ name: long }), [{ op: 'describe', agent_id: 'a-t', name: 'x'.repeat(64) }]);
  assert.deepEqual(agentChanges({ register: null, describes: 'host', agents: [{ ...T, name: 'x'.repeat(64) }], all: [{ ...T, name: 'x'.repeat(64) }],
    observed: [thread({ name: long })], matches: { 'a-t': 'T1' } }).changes, []);
  // what the instance does not say is left alone; an agent being expired too
  assert.deepEqual(go({ name: null, workspace_label: null, profile: undefined }), [{ op: 'describe', agent_id: 'a-t', name: 'app' }]); // its folder's name, as when registering
  assert.deepEqual(go({ name: 'Other' }, { ignored: new Set(['a-t']) }), []);
  // a host rostr describes is renamed by reconcile instead: nothing here
  assert.deepEqual(agentChanges({ register: null, agents: [T], all: [T], observed: [thread({ name: 'Other' })], matches: { 'a-t': 'T1' } }).changes, []);
  // with [register] on such a host: untracked threads register under the profile the host says, bound ones follow
  const reg = { space: 'personal', profiles: {}, paths: [] };
  assert.deepEqual(agentChanges({ register: reg, describes: 'host', agents: [T], all: [T], matches: { 'a-t': 'T1' },
    observed: [thread({ name: 'Renamed' }), thread({ id: 'T2', session_id: 'T2', name: 'Second' })] }).changes, [
    { op: 'describe', agent_id: 'a-t', name: 'Renamed' },
    { op: 'register', instance_id: 'T2', name: 'Second', space: 'personal', kind: 'claude', cwd: '/src/app', profile: 'claudeAgent', workspace_label: 'app', session_id: 'T2', reports_to: null },
  ]);
});
