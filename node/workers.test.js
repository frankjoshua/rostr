const test = require('node:test');
const assert = require('node:assert/strict');
const { workerChanges, retiring, pruneRemoved, KEEP_REMOVED_MS } = require('./workers');

const workers = { label: /^([A-Za-z][A-Za-z_]*)-[0-9]+$/, repo: false, profiles: { omp: 'omp', claude: 'cl' } };
const CTO = { id: 'a-cto', name: 'CTO', space_slug: 'tesseract', kind: 'omp', cwd: '/agents/cto', reports_to: null };
const row = (over) => ({ ...CTO, ...over });
const pane = (over) => ({ pane_id: 'w8:p1', workspace_id: 'w8', workspace_label: 'CTO-68', checkout_path: '/w/a', repo_root: '/src/app', cwd: '/w/a',
  kind: 'omp', agent_name: null, agent_status: 'idle', session_id: 'S1', ...over });
const run = (over) => {
  const all = over.all ?? over.agents ?? [CTO];
  return workerChanges({ workers, agents: all, all, observed: [pane()], matches: {}, ...over });
};

test('an untracked agent in a matching linked worktree is registered, reporting to the named agent in its space', () => {
  assert.deepEqual(run({}).changes, [{
    op: 'register', pane_id: 'w8:p1', name: 'CTO-68', space: 'tesseract', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'CTO-68', session_id: 'S1', reports_to: 'a-cto',
  }]);
  assert.equal(run({ observed: [pane({ kind: 'claude', session_id: null })] }).changes[0].profile, 'cl');
  assert.equal(run({ observed: [pane({ kind: 'claude', session_id: null })] }).changes[0].session_id, null);
});

test('manager lookup: case-insensitive name; no match, several matches or a label that does not match → nothing', () => {
  assert.equal(run({ agents: [row({ name: 'cto' })] }).changes[0].reports_to, 'a-cto');
  assert.deepEqual(run({ agents: [row({ name: 'CFO' })] }).changes, []);
  assert.deepEqual(run({ agents: [row(), row({ id: 'a-cto2', name: 'cto', space_slug: 'other' })] }).changes, []);
  for (const label of ['scratch', 'CTO-x', 'CTO-68b', null]) assert.deepEqual(run({ observed: [pane({ workspace_label: label })] }).changes, [], label);
});

test('repo rule: with repo on, a worktree no label rule resolves reports to the single runnable agent in its repo root', () => {
  const APP = row({ id: 'a-app', name: 'app', space_slug: 'work', cwd: '/src/app/' }); // cwd compared path-normalised
  const repo = { ...workers, repo: true };
  const go = (over) => workerChanges({ workers: repo, agents: [CTO, APP], all: [CTO, APP], observed: [pane()], matches: {}, ...over }).changes;
  const feature = pane({ workspace_label: 'feature' });
  assert.deepEqual(go({ observed: [feature] }), [{
    op: 'register', pane_id: 'w8:p1', name: 'feature', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'feature', session_id: 'S1', reports_to: 'a-app',
  }]);
  assert.equal(go({})[0].reports_to, 'a-cto');                                   // the label rule comes first
  assert.equal(go({ observed: [pane({ workspace_label: 'CFO-1' })] })[0].reports_to, 'a-app'); // label names no agent: repo rule
  assert.deepEqual(go({ workers, observed: [feature] }), []);                   // repo off
  assert.equal(go({ workers: { ...repo, label: null } })[0].reports_to, 'a-app'); // repo only
  assert.deepEqual(go({ observed: [pane({ workspace_label: 'feature', repo_root: '/src/other' })] }), []); // no agent in that repo
  const twin = row({ id: 'a-app2', name: 'app2', cwd: '/src/app' });
  assert.deepEqual(go({ agents: [CTO, APP, twin], all: [CTO, APP, twin], observed: [feature] }), []); // two candidates
  assert.deepEqual(go({ agents: [CTO], all: [CTO, APP], observed: [feature] }), []); // the repo agent is not runnable here
  assert.deepEqual(go({ observed: [pane({ workspace_label: null })] }), []);     // nothing to name it after
});

test('two agent panes in one worktree both produce register items (the server names them name, name-2)', () => {
  const observed = [pane(), pane({ pane_id: 'w8:p2', kind: 'claude', session_id: 'S2' })];
  assert.deepEqual(run({ observed }).changes.map((c) => [c.op, c.pane_id, c.name, c.profile, c.session_id, c.reports_to]),
    [['register', 'w8:p1', 'CTO-68', 'omp', 'S1', 'a-cto'], ['register', 'w8:p2', 'CTO-68', 'cl', 'S2', 'a-cto']]);
});

test('only panes in a linked worktree; a plain shell, a missing profile or a held pane is skipped', () => {
  assert.deepEqual(run({ observed: [pane({ checkout_path: null })] }).changes, []); // not a linked worktree
  assert.deepEqual(run({ observed: [pane({ kind: null, agent_status: null })] }).changes, []);
  const r = run({ observed: [pane({ kind: 'codex' })] });
  assert.deepEqual([r.changes, [...r.missingProfiles]], [[], ['codex']]);
  assert.deepEqual(run({ held: new Set(['w8:p1']) }).changes, []); // bound to a refused or retiring agent
  assert.deepEqual(workerChanges({ workers: null, agents: [CTO], all: [CTO], observed: [pane()], matches: {} }).changes, []);
});

test('a bound agent is not registered again; it is linked only while its reports_to is null, never to itself', () => {
  const W = row({ id: 'a-w', name: 'CTO-68', cwd: '/w/a' });
  const matches = { 'a-w': 'w8:p1' };
  assert.deepEqual(run({ agents: [CTO, W], matches }).changes, [{ op: 'link', agent_id: 'a-w', reports_to: 'a-cto' }]);
  assert.deepEqual(run({ agents: [CTO, { ...W, reports_to: 'p-someone' }], matches }).changes, []); // a manual link stays
  assert.deepEqual(run({ agents: [CTO, { ...W, reports_to: undefined }], matches }).changes, []);    // a server without reports_to
  assert.deepEqual(run({ agents: [CTO], matches: { 'a-cto': 'w8:p1' } }).changes, []);                // the manager itself
  // an exited bound agent (plain shell) is still bound: no register, a link while reports_to is null
  assert.deepEqual(run({ agents: [CTO, W], matches, observed: [pane({ kind: null })] }).changes.map((c) => c.op), ['link']);
});

test('pending items stop once desired shows the result', () => {
  assert.equal(run({}).changes.length, 1);
  // the server registered and bound the pane: reconcile matches it, reports_to is set
  const W = row({ id: 'a-w', name: 'CTO-68', cwd: '/w/a', reports_to: 'p-cto' });
  assert.deepEqual(run({ agents: [CTO, W], matches: { 'a-w': 'w8:p1' } }).changes, []);
  // retire: once the agent is gone from desired, nothing is repeated
  assert.equal(workerChanges({ workers, agents: [], all: [W], observed: [], matches: {}, removed: { '/w/a': 1 } }).changes.length, 1);
  assert.deepEqual(workerChanges({ workers, agents: [], all: [], observed: [], matches: {}, removed: { '/w/a': 1 } }).changes, []);
});

test('retire: agents whose cwd is the removed checkout or under it, not a sibling sharing its prefix', () => {
  const all = [row({ id: 'a', cwd: '/w/a' }), row({ id: 'b', cwd: '/w/a/sub' }), row({ id: 'c', cwd: '/w/ab' }), row({ id: 'd', cwd: '/w' })];
  assert.deepEqual(retiring(all, { '/w/a': 1 }), { a: '/w/a', b: '/w/a' });
  const { changes } = workerChanges({ workers: null, agents: [], all, observed: [], matches: {}, removed: { '/w/a': 1 } });
  assert.deepEqual(changes, [{ op: 'retire', agent_id: 'a', checkout_path: '/w/a' }, { op: 'retire', agent_id: 'b', checkout_path: '/w/a' }]);
  // a pane still showing a removed checkout is never registered
  assert.deepEqual(run({ removed: { '/w/a': 1 } }).changes, []);
});

test('removed paths: kept while a desired agent is in them, for at most 7 days', () => {
  const now = 10 * KEEP_REMOVED_MS;
  const agents = [row({ cwd: '/w/a/sub' })];
  assert.deepEqual(pruneRemoved({ '/w/a': now - 1000, '/w/b': now - 1000, '/w/a/sub/x': now }, agents, now), { '/w/a': now - 1000 });
  assert.deepEqual(pruneRemoved({ '/w/a': now - KEEP_REMOVED_MS }, agents, now), {});
  assert.deepEqual(pruneRemoved({ '/w/a': now }, [row({ cwd: '/w/ab' })], now), {});
});
