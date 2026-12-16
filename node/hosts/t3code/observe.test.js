'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toObserved, statusOf, tokensOf, kindOf, fateOf } = require('./observe');
const { snapshotProblems } = require('../contract');

// A t3_thread_list item and its t3_thread_read `thread`, as T3 Code 0.1.13 answers (ids and names are examples).
const item = (over = {}) => ({
  threadId: '6f1c2a54-0d0b-4a53-9a51-2f4f7c1f0a01', projectId: 'b7d5c1de-3c55-4f0e-8a44-0c1f5a3e9b02', title: 'Fix the flaky build',
  link: 'https://app.t3.codes/threads/0192f1c4-0000-7000-8000-00000000e001/mcp%3A6f1c2a54-0d0b-4a53-9a51-2f4f7c1f0a01',
  createdBy: 'user', creationSource: 'web', status: 'completed', latestRunId: 'run-9', providerInstanceId: 'claudeAgent', model: 'claude-example-1',
  runtimeMode: 'full-access', interactionMode: 'default', linkedPullRequest: null, pullRequests: [], pullRequestCount: 0, openPullRequestCount: 0,
  settled: false, settledAt: null, snoozed: false, snoozedUntil: null, pinned: false, blockedOnThreadWait: false, pendingBackgroundTasks: [],
  parentThreadId: null, relationshipToParent: null, itemCount: 34, createdAt: '2026-10-06T09:00:00.000Z', updatedAt: '2026-10-06T12:00:00.000Z', ...over,
});
const detail = (over = {}) => ({ ...item(), activeRunId: null, branch: 't3code/fix-build', worktreePath: '/home/alice/.t3/worktrees/app/fix-build', runCount: 3, pendingRequestCount: 0, archived: false, ...over });
const lookups = {
  projects: new Map([['b7d5c1de-3c55-4f0e-8a44-0c1f5a3e9b02', { id: 'b7d5c1de-3c55-4f0e-8a44-0c1f5a3e9b02', title: 'app', workspaceRoot: '/home/alice/app' }]]),
  drivers: new Map([['claudeAgent', 'claudeAgent'], ['codex', 'codex'], ['omp_work', 'acpRegistry']]),
};

test('toObserved: a thread is an instance in the engine\'s names, its id also its session, its project its workspace', () => {
  const t = item();
  const [inst] = toObserved([t], { ...lookups, details: new Map([[t.threadId, detail()]]) });
  assert.deepEqual(inst, {
    id: t.threadId, uid: null, kind: 'claude', name: 'Fix the flaky build', cwd: '/home/alice/.t3/worktrees/app/fix-build', status: 'done',
    session_id: t.threadId, workspace_id: t.projectId, workspace_label: 'app', focused: null, profile: 'claudeAgent',
    tokens: [{ source: 't3-thread', name: 'branch', text: 't3code/fix-build' }, { source: 't3-thread', name: 'mode', text: 'full-access' }],
    links: { web: t.link },
    inference: { model: { id: 'claude-example-1', provider: 'claudeAgent', source: 't3-thread', reported_at: '2026-10-06T12:00:00.000Z' }, effort: null },
  });
  assert.deepEqual(snapshotProblems({ instances: [inst] }), []);
});

test('toObserved: what a thread lacks is absent, never guessed', () => {
  const bare = item({ title: '  ', link: 'javascript:alert(1)', model: '', providerInstanceId: 'somewhere-new', projectId: 'unknown-project' });
  const [inst] = toObserved([bare], lookups); // not read yet, its project and provider not known
  assert.deepEqual([inst.name, inst.cwd, inst.kind, inst.workspace_label, inst.links, inst.inference, inst.profile],
    [null, null, 'unknown', null, {}, null, 'somewhere-new']);
  assert.deepEqual(snapshotProblems({ instances: [inst] }), []);
  // without a worktree of its own a thread works in its project's folder
  const [local] = toObserved([item()], { ...lookups, details: new Map([[item().threadId, detail({ worktreePath: null, branch: null })]]) });
  assert.equal(local.cwd, '/home/alice/app');
});

test('toObserved: a settled or archived thread is no instance unless kept while settled; a subagent\'s thread reports to its parent\'s', () => {
  const open = item(), settled = item({ threadId: 't-settled', settled: true, settledAt: '2026-10-06T12:30:00.000Z' }), archived = item({ threadId: 't-archived' });
  const child = item({ threadId: 't-child', parentThreadId: open.threadId, relationshipToParent: 'subagent' });
  const fork = item({ threadId: 't-fork', parentThreadId: open.threadId, relationshipToParent: 'fork' });
  const details = new Map([['t-archived', detail({ threadId: 't-archived', archived: true })]]);
  const out = toObserved([open, settled, archived, child, fork], { ...lookups, details });
  assert.deepEqual(out.map((p) => [p.id, p.owner ?? null]), [[open.threadId, null], ['t-child', { instance: open.threadId }], ['t-fork', null]]);
  // a persistent agent's settled thread stays observed as idle with a settled token; archiving still drops it
  const archivedSettled = item({ threadId: 't-arch-settled', settled: true });
  details.set('t-arch-settled', detail({ threadId: 't-arch-settled', settled: true, archived: true }));
  const kept = toObserved([open, settled, archivedSettled], { ...lookups, details, keepSettled: new Set(['t-settled', 't-arch-settled']) });
  assert.deepEqual(kept.map((p) => [p.id, p.status]), [[open.threadId, 'done'], ['t-settled', 'idle']]);
  assert.ok(kept[1].tokens.some((tok) => tok.name === 'settled' && tok.text === 'settled'));
  assert.deepEqual(snapshotProblems({ instances: kept }), []);
});

test('statusOf: a pending request blocks; a run under way or held by background work is working; an ended one says how it ended', () => {
  const of = (over, d) => statusOf(item(over), d);
  for (const status of ['preparing', 'queued', 'starting', 'running', 'waiting']) assert.equal(of({ status }), 'working', status);
  assert.equal(of({ status: 'waiting' }, detail({ pendingRequestCount: 1 })), 'blocked'); // an approval or a question
  assert.equal(of({ status: 'completed' }, detail({ pendingRequestCount: 2 })), 'blocked');
  assert.equal(of({ status: 'completed' }), 'done');
  // put off by its owner: T3 hides it until its time, so it waits for no one's eyes; it still shows what it does
  assert.equal(of({ status: 'completed', snoozed: true, snoozedUntil: '2026-10-07T08:00:00.000Z' }), 'idle');
  assert.equal(of({ status: 'running', snoozed: true }), 'working');
  assert.equal(of({ status: 'completed', snoozed: true }, detail({ pendingRequestCount: 1 })), 'blocked');
  assert.equal(of({ status: 'failed' }), 'blocked');
  for (const status of ['idle', 'interrupted', 'cancelled', 'rolled_back']) assert.equal(of({ status }), 'idle', status);
  // the turn ended, the thread is still at work
  assert.equal(of({ status: 'completed', blockedOnThreadWait: true }), 'working');
  assert.equal(of({ status: 'completed', pendingBackgroundTasks: [{ taskId: 'b1', kind: 'command', awaited: true }] }), 'working');
  assert.equal(of({ status: 'completed', pendingBackgroundTasks: [{ taskId: 'b2', kind: 'subagent' }] }), 'working');
  assert.equal(of({ status: 'completed', pendingBackgroundTasks: [{ taskId: 'b3', kind: 'command' }] }), 'done'); // a server left running holds nothing
});

test('tokensOf: the pull request, branch, mode and snooze of a thread, for display', () => {
  const pr = { projectId: 'p', repository: 'example/app', number: 12, url: 'https://git.example.net/example/app/pull/12' };
  const t = item({ linkedPullRequest: pr, pullRequests: [{ number: 11, state: 'merged' }, { number: 12, state: 'open' }], snoozed: true, snoozedUntil: '2026-10-07T08:00:00.000Z', runtimeMode: 'approval-required' });
  assert.deepEqual(tokensOf(t, detail({ branch: 'fix/build' })), [
    { source: 't3-thread', name: 'branch', text: 'fix/build' },
    { source: 't3-thread', name: 'mode', text: 'approval-required' },
    { source: 't3-thread', name: 'pr', text: '#12 open' },
    { source: 't3-thread', name: 'snoozed', text: 'until 2026-10-07T08:00:00.000Z' },
  ]);
  assert.deepEqual(tokensOf(item({ linkedPullRequest: pr, runtimeMode: null, snoozed: true })), [
    { source: 't3-thread', name: 'pr', text: '#12' }, { source: 't3-thread', name: 'snoozed', text: 'snoozed' },
  ]);
  assert.equal(tokensOf(item(), detail({ branch: 'b'.repeat(200) })).find((x) => x.name === 'branch').text.length, 120);
});

test('kindOf: a provider\'s driver is the kind, under the name rostr knows the program by', () => {
  assert.deepEqual(['claudeAgent', 'codex', 'pi', 'opencode', 'acpRegistry', 'Some Driver!', '9lives', '', undefined, 'x'.repeat(40)].map(kindOf),
    ['claude', 'codex', 'pi', 'opencode', 'acp', 'some-driver', 'lives', 'unknown', 'unknown', 'x'.repeat(32)]);
});

test('fateOf: what the record says became of a thread that is no longer listed', () => {
  assert.equal(fateOf(null), 'deleted');
  assert.equal(fateOf(detail({ settled: true })), 'settled');
  assert.equal(fateOf(detail({ archived: true, settled: true })), 'archived');
  assert.equal(fateOf(detail()), null); // still open: not listed for another reason, nothing an owner did
});
