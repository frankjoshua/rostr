const test = require('node:test');
const assert = require('node:assert/strict');
const { agentChanges, watchPanes, keepDesired, releasedPanes, retiring, pruneRemoved, KEEP_REMOVED_MS, CONFIRM_MS } = require('./register');

const register = { space: 'personal', profiles: { omp: 'omp', claude: 'cl' }, label: /^([A-Za-z][A-Za-z_]*)-[0-9]+$/, repo: false };
const CTO = { id: 'a-cto', name: 'CTO', space_slug: 'work', kind: 'omp', cwd: '/agents/cto', reports_to: null };
const row = (over) => ({ ...CTO, ...over });
const pane = (over) => ({ pane_id: 'w8:p1', workspace_id: 'w8', workspace_label: 'CTO-68', checkout_path: '/w/a', repo_root: '/src/app', cwd: '/w/a',
  kind: 'omp', agent_name: null, agent_status: 'idle', session_id: 'S1', ...over });
const plain = (over) => pane({ pane_id: 'w2:p1', workspace_id: 'w2', workspace_label: 'notes', checkout_path: null, repo_root: null, cwd: '/home/alice/notes', ...over });
const run = (over) => {
  const all = over.all ?? over.agents ?? [CTO];
  return agentChanges({ register, agents: all, all, observed: [pane()], matches: {}, ...over });
};
const fields = (c) => [c.name, c.space, c.reports_to];

test('an untracked agent in a matching linked worktree is registered, reporting to the named agent in its space', () => {
  assert.deepEqual(run({}).changes, [{
    op: 'register', pane_id: 'w8:p1', name: 'CTO-68', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'CTO-68', session_id: 'S1', reports_to: 'a-cto',
  }]);
  assert.equal(run({ observed: [pane({ kind: 'claude', session_id: null })] }).changes[0].profile, 'cl');
  assert.equal(run({ observed: [pane({ kind: 'claude', session_id: null })] }).changes[0].session_id, null);
});

test('an untracked agent outside a worktree goes to register.space with no manager, even when its label would name one', () => {
  assert.deepEqual(run({ observed: [plain()] }).changes, [{
    op: 'register', pane_id: 'w2:p1', name: 'notes', space: 'personal', kind: 'omp', cwd: '/home/alice/notes', profile: 'omp',
    workspace_label: 'notes', session_id: 'S1', reports_to: null,
  }]);
  assert.deepEqual(fields(run({ observed: [plain({ workspace_label: 'CTO-68' })] }).changes[0]), ['CTO-68', 'personal', null]);
});

test('name: the herdr agent name, else the workspace label, else the folder name', () => {
  assert.equal(run({ observed: [plain({ agent_name: 'scribe' })] }).changes[0].name, 'scribe');
  assert.equal(run({ observed: [plain()] }).changes[0].name, 'notes');
  assert.equal(run({ observed: [plain({ workspace_label: null, cwd: '/home/alice/src/app' })] }).changes[0].name, 'app');
  assert.equal(run({ observed: [pane({ agent_name: 'scribe' })] }).changes[0].name, 'scribe'); // a worktree's agent too
});

test('manager lookup: case-insensitive name; no match, several matches or a label that does not match → register.space, no manager', () => {
  assert.equal(run({ agents: [row({ name: 'cto' })] }).changes[0].reports_to, 'a-cto');
  assert.deepEqual(fields(run({ agents: [row({ name: 'CFO' })] }).changes[0]), ['CTO-68', 'personal', null]);
  assert.deepEqual(fields(run({ agents: [row(), row({ id: 'a-cto2', name: 'cto', space_slug: 'other' })] }).changes[0]), ['CTO-68', 'personal', null]);
  for (const label of ['scratch', 'CTO-x', 'CTO-68b']) assert.deepEqual(fields(run({ observed: [pane({ workspace_label: label })] }).changes[0]), [label, 'personal', null], label);
  assert.deepEqual(fields(run({ observed: [pane({ workspace_label: null })] }).changes[0]), ['a', 'personal', null]); // named after its folder
});

test('repo rule: with repo on, a worktree no label rule resolves reports to the single runnable agent in its repo root', () => {
  const APP = row({ id: 'a-app', name: 'app', space_slug: 'work', cwd: '/src/app/' }); // cwd compared path-normalised
  const repo = { ...register, repo: true };
  const go = (over) => agentChanges({ register: repo, agents: [CTO, APP], all: [CTO, APP], observed: [pane()], matches: {}, ...over }).changes;
  const feature = pane({ workspace_label: 'feature' });
  assert.deepEqual(go({ observed: [feature] }), [{
    op: 'register', pane_id: 'w8:p1', name: 'feature', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'feature', session_id: 'S1', reports_to: 'a-app',
  }]);
  assert.equal(go({})[0].reports_to, 'a-cto');                                   // the label rule comes first
  assert.equal(go({ observed: [pane({ workspace_label: 'CFO-1' })] })[0].reports_to, 'a-app'); // label names no agent: repo rule
  assert.equal(go({ register, observed: [feature] })[0].reports_to, null);       // repo off
  assert.equal(go({ register: { ...repo, label: null } })[0].reports_to, 'a-app'); // repo only
  assert.equal(go({ observed: [pane({ workspace_label: 'feature', repo_root: '/src/other' })] })[0].reports_to, null); // no agent in that repo
  const twin = row({ id: 'a-app2', name: 'app2', cwd: '/src/app' });
  assert.equal(go({ agents: [CTO, APP, twin], all: [CTO, APP, twin], observed: [feature] })[0].reports_to, null); // two candidates
  assert.equal(go({ agents: [CTO], all: [CTO, APP], observed: [feature] })[0].reports_to, null); // the repo agent is not runnable here
});

test('several agents in one folder, with or without sessions, each produce a register item (the server names them name, name-2)', () => {
  const observed = [pane(), pane({ pane_id: 'w8:p2', kind: 'claude', session_id: 'S2' })];
  assert.deepEqual(run({ observed }).changes.map((c) => [c.op, c.pane_id, c.name, c.profile, c.session_id, c.reports_to]),
    [['register', 'w8:p1', 'CTO-68', 'omp', 'S1', 'a-cto'], ['register', 'w8:p2', 'CTO-68', 'cl', 'S2', 'a-cto']]);
  const quiet = [plain({ session_id: null }), plain({ pane_id: 'w2:p2', session_id: null })];
  assert.deepEqual(run({ observed: quiet }).changes.map((c) => [c.pane_id, c.name, c.session_id]), [['w2:p1', 'notes', null], ['w2:p2', 'notes', null]]);
});

test('a plain shell, a missing profile, a held pane or register off is skipped', () => {
  assert.deepEqual(run({ observed: [pane({ kind: null, agent_status: null })] }).changes, []);
  const r = run({ observed: [plain({ kind: 'codex' })] });
  assert.deepEqual([r.changes, [...r.missingProfiles]], [[], ['codex']]);
  assert.deepEqual(run({ held: new Set(['w8:p1']) }).changes, []); // bound to a refused or retiring agent, or in a conflict
  assert.deepEqual(agentChanges({ register: null, agents: [CTO], all: [CTO], observed: [pane(), plain()], matches: {} }).changes, []);
});

test('a bound agent is not registered again; in a worktree it is linked only while its reports_to is null, never to itself', () => {
  const W = row({ id: 'a-w', name: 'CTO-68', cwd: '/w/a' });
  const matches = { 'a-w': 'w8:p1' };
  assert.deepEqual(run({ agents: [CTO, W], matches }).changes, [{ op: 'link', agent_id: 'a-w', reports_to: 'a-cto' }]);
  assert.deepEqual(run({ agents: [CTO, { ...W, reports_to: 'p-someone' }], matches }).changes, []); // a manual link stays
  assert.deepEqual(run({ agents: [CTO, { ...W, reports_to: undefined }], matches }).changes, []);    // a server without reports_to
  assert.deepEqual(run({ agents: [CTO], matches: { 'a-cto': 'w8:p1' } }).changes, []);                // the manager itself
  assert.deepEqual(run({ agents: [CTO, W], matches: { 'a-w': 'w2:p1' }, observed: [plain({ workspace_label: 'CTO-68' })] }).changes, []); // not a worktree
  // an exited bound agent (plain shell) is still bound: no register, a link while reports_to is null
  assert.deepEqual(run({ agents: [CTO, W], matches, observed: [pane({ kind: null })] }).changes.map((c) => c.op), ['link']);
});

test('pending items stop once desired shows the result', () => {
  assert.equal(run({}).changes.length, 1);
  // the server registered and bound the pane: reconcile matches it, reports_to is set
  const W = row({ id: 'a-w', name: 'CTO-68', cwd: '/w/a', reports_to: 'p-cto' });
  assert.deepEqual(run({ agents: [CTO, W], matches: { 'a-w': 'w8:p1' } }).changes, []);
  // retire: once the agent is gone from desired, nothing is repeated
  assert.equal(agentChanges({ register, agents: [], all: [W], observed: [], matches: {}, removed: { '/w/a': 1 } }).changes.length, 1);
  assert.deepEqual(agentChanges({ register, agents: [], all: [], observed: [], matches: {}, removed: { '/w/a': 1 } }).changes, []);
  assert.equal(agentChanges({ register, agents: [], all: [W], observed: [], matches: {}, closed: { 'a-w': { pane_id: 'w8:p1' } } }).changes.length, 1);
  assert.deepEqual(agentChanges({ register, agents: [], all: [], observed: [], matches: {}, closed: { 'a-w': { pane_id: 'w8:p1' } } }).changes, []);
  assert.equal(agentChanges({ register, agents: [], all: [W], observed: [], matches: {}, exits: { 'a-w': { pane_id: 'w8:p1' } } }).changes.length, 1);
  assert.deepEqual(agentChanges({ register, agents: [], all: [], observed: [], matches: {}, exits: { 'a-w': { pane_id: 'w8:p1' } } }).changes, []);
});

test('retire: agents whose cwd is the removed checkout or under it, not a sibling sharing its prefix', () => {
  const all = [row({ id: 'a', cwd: '/w/a' }), row({ id: 'b', cwd: '/w/a/sub' }), row({ id: 'c', cwd: '/w/ab' }), row({ id: 'd', cwd: '/w' })];
  assert.deepEqual(retiring(all, { '/w/a': 1 }), { a: '/w/a', b: '/w/a' });
  const { changes } = agentChanges({ register: null, agents: [], all, observed: [], matches: {}, removed: { '/w/a': 1 } });
  assert.deepEqual(changes, [{ op: 'retire', agent_id: 'a', checkout_path: '/w/a' }, { op: 'retire', agent_id: 'b', checkout_path: '/w/a' }]);
  // a pane still showing a removed checkout is never registered
  assert.deepEqual(run({ removed: { '/w/a': 1 } }).changes, []);
});

test('retire: an agent whose pane was closed by hand, or whose program ended, with the pane, register on or off', () => {
  const closed = { 'a-cto': { pane_id: 'w1:p1', at: 5 } };
  assert.deepEqual(agentChanges({ register: null, agents: [], all: [CTO], observed: [], matches: {}, closed }).changes,
    [{ op: 'retire', agent_id: 'a-cto', reason: 'pane_closed', pane_id: 'w1:p1' }]);
  assert.deepEqual(agentChanges({ register: null, agents: [], all: [CTO], observed: [], matches: {}, exits: closed }).changes,
    [{ op: 'retire', agent_id: 'a-cto', reason: 'exited', pane_id: 'w1:p1' }]);
  assert.deepEqual(keepDesired({ ...closed, 'a-gone': { pane_id: 'w9:p1', at: 5 } }, [CTO]), closed);
});

test('after an exit: the pane is not registered while the old program is gone; a program started there again is a new agent', () => {
  const S = row({ id: 'a-solo', name: 'notes', cwd: '/home/alice/notes', relaunch_on_exit: false });
  const exits = { 'a-solo': { pane_id: 'w2:p1', at: 5 } };
  const shell = plain({ terminal_id: 't1', kind: null, agent_status: null, session_id: null });
  // pending: the agent is left out of reconcile (unmatched), its pane held while desired still binds it to the pane
  const pending = agentChanges({ register, agents: [CTO], all: [CTO, S], observed: [plain({ terminal_id: 't1' })], matches: {}, held: new Set(['w2:p1']), exits });
  assert.deepEqual(pending.changes, [{ op: 'retire', agent_id: 'a-solo', reason: 'exited', pane_id: 'w2:p1' }]);
  // retired: the bindings dropped it when it left reconcile, so its pane is not released
  assert.deepEqual(releasedPanes({}, { bindings: {}, agents: [CTO], observed: [shell] }), {});
  assert.deepEqual(agentChanges({ register, agents: [CTO], all: [CTO], observed: [shell], matches: {} }).changes, []);
  const again = plain({ terminal_id: 't1', session_id: 'S2' });
  assert.deepEqual(releasedPanes({}, { bindings: {}, agents: [CTO], observed: [again] }), {});
  assert.deepEqual(agentChanges({ register, agents: [CTO], all: [CTO], observed: [again], matches: {} }).changes.map((c) => [c.op, c.pane_id, c.session_id]),
    [['register', 'w2:p1', 'S2']]);
});

test('released: a pane whose agent left desired while running there is held until that agent exits', () => {
  const running = (o) => plain({ pane_id: 'w2:p1', terminal_id: 't1', ...o });
  const bindings = { 'a-gone': { pane_id: 'w2:p1' }, 'a-cto': { pane_id: 'w1:p1' } };
  let released = releasedPanes({}, { bindings, agents: [CTO], observed: [running(), pane({ pane_id: 'w1:p1' })] });
  assert.deepEqual(released, { 'w2:p1': 't1' });                                                 // retired; CTO still desired
  assert.deepEqual(run({ observed: [running()], held: new Set(Object.keys(released)) }).changes, []);
  released = releasedPanes(released, { bindings: {}, agents: [CTO], observed: [running()] });    // bindings no longer name it
  assert.deepEqual(released, { 'w2:p1': 't1' });
  assert.deepEqual(releasedPanes(released, { bindings: {}, agents: [CTO], observed: [running({ kind: null })] }), {}); // it exited
  assert.deepEqual(releasedPanes(released, { bindings: {}, agents: [CTO], observed: [running({ terminal_id: 't2' })] }), {}); // another terminal
  assert.deepEqual(releasedPanes(released, { bindings: {}, agents: [CTO], observed: [] }), {});   // pane gone
});

test('removed paths: kept while a desired agent is in them, for at most 7 days', () => {
  const now = 10 * KEEP_REMOVED_MS;
  const agents = [row({ cwd: '/w/a/sub' })];
  assert.deepEqual(pruneRemoved({ '/w/a': now - 1000, '/w/b': now - 1000, '/w/a/sub/x': now }, agents, now), { '/w/a': now - 1000 });
  assert.deepEqual(pruneRemoved({ '/w/a': now - KEEP_REMOVED_MS }, agents, now), {});
  assert.deepEqual(pruneRemoved({ '/w/a': now }, [row({ cwd: '/w/ab' })], now), {});
});

const watch = (o) => watchPanes({ gone: new Map(), observed: [], exited: new Set(), ...o });
const at = (pane_id, terminal_id, kind = 'omp') => ({ pane_id, terminal_id, kind });

test('hand close: a seen pane missing from two observations CONFIRM_MS apart, with no exit announced', () => {
  const seen = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true }], ['b', { pane_id: 'w2:p1', terminal_id: 't2', running: true }]]);
  const step = (s, gone, now, ends = new Set()) => watch({ seen: s, gone, observed: [at('w2:p1', 't2')], ends, now });
  for (const ends of [new Set(), new Set(['a'])]) {                                     // the same whatever relaunch_on_exit
    const first = step(seen, new Map(), 1000, ends);
    assert.deepEqual(first.confirmed, []);
    assert.deepEqual([...first.gone], [['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true, reason: 'pane_closed', at: 1000 }]]);
    assert.deepEqual([...first.seen.keys()], ['a', 'b']);                                // still watched until confirmed
    assert.deepEqual(step(first.seen, first.gone, 1000 + CONFIRM_MS - 1, ends).confirmed, []); // too soon
    const second = step(first.seen, first.gone, 1000 + CONFIRM_MS, ends);
    assert.deepEqual(second.confirmed, [{ agent_id: 'a', pane_id: 'w1:p1', reason: 'pane_closed' }]);
    assert.deepEqual([...second.seen.keys()], ['b']);
    assert.equal(second.gone.size, 0);
  }
});

test('hand close: not when the pane comes back, keeps its terminal under a new pane id, or herdr announced its exit', () => {
  const seen = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true }]]);
  const gone = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true, reason: 'pane_closed', at: 0 }]]);
  const later = CONFIRM_MS * 2;
  const back = watch({ seen, gone, observed: [at('w1:p1', 't1')], now: later });
  assert.deepEqual([back.confirmed, back.gone.size, [...back.seen.keys()]], [[], 0, ['a']]);
  const moved = watch({ seen, gone, observed: [at('w5:p2', 't1')], now: later });
  assert.deepEqual([moved.confirmed, moved.gone.size], [[], 0]);
  const exited = watch({ seen, gone, exited: new Set(['w1:p1']), now: later });
  assert.deepEqual([exited.confirmed, exited.gone.size, exited.seen.size], [[], 0, 0]); // forgotten: relaunched like any exit
  // nothing seen in this run (a restarted herdr, a client that was not watching): nothing can be a hand close
  assert.deepEqual(watch({ seen: new Map(), now: later }).confirmed, []);
});

test('exit: an agent not relaunched on exit, seen running, whose pane runs no agent or died, confirmed CONFIRM_MS later', () => {
  const seen = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true }]]);
  const ends = new Set(['a']);
  // quit, the pane stays (a plain shell)
  const first = watch({ seen, observed: [at('w1:p1', 't1', null)], ends, now: 1000 });
  assert.deepEqual([first.confirmed, [...first.gone]], [[], [['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true, reason: 'exited', at: 1000 }]]]);
  assert.deepEqual(watch({ seen: first.seen, gone: first.gone, observed: [at('w1:p1', 't1', null)], ends, now: 1000 + CONFIRM_MS - 1 }).confirmed, []);
  const second = watch({ seen: first.seen, gone: first.gone, observed: [at('w1:p1', 't1', null)], ends, now: 1000 + CONFIRM_MS });
  assert.deepEqual([second.confirmed, second.gone.size, second.seen.size], [[{ agent_id: 'a', pane_id: 'w1:p1', reason: 'exited' }], 0, 0]);
  // its pane died (pane.exited) and herdr removed it; the exit stays an exit once herdr forgets the pane
  const died = watch({ seen, exited: new Set(['w1:p1']), ends, now: 1000 });
  assert.deepEqual([...died.gone.values()].map((g) => g.reason), ['exited']);
  assert.deepEqual(watch({ seen: died.seen, gone: died.gone, ends, now: 1000 + CONFIRM_MS }).confirmed, [{ agent_id: 'a', pane_id: 'w1:p1', reason: 'exited' }]);
  // the shell first, then the pane gone with the exit announced: one exit, timed from the first look
  assert.deepEqual(watch({ seen: first.seen, gone: first.gone, exited: new Set(['w1:p1']), ends, now: 1000 + CONFIRM_MS }).confirmed,
    [{ agent_id: 'a', pane_id: 'w1:p1', reason: 'exited' }]);
});

test('exit: not when started again in time, relaunched on exit, never seen running this run, or nothing seen', () => {
  const seen = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true }]]);
  const gone = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true, reason: 'exited', at: 0 }]]);
  const later = CONFIRM_MS * 2;
  const again = watch({ seen, gone, observed: [at('w1:p1', 't1')], ends: new Set(['a']), now: later });
  assert.deepEqual([again.confirmed, again.gone.size, [...again.seen.keys()]], [[], 0, ['a']]);
  const shell = [at('w1:p1', 't1', null)];
  const relaunched = watch({ seen, observed: shell, now: later });                       // relaunch_on_exit: reconcile holds it
  assert.deepEqual([relaunched.confirmed, relaunched.gone.size, [...relaunched.seen.keys()]], [[], 0, ['a']]);
  assert.deepEqual(watch({ seen, exited: new Set(['w1:p1']), now: later }).seen.size, 0); // relaunch_on_exit, pane died: relaunched
  // a shell already when this run first saw it (a restarted herdr or client): reconcile holds and relaunches it
  const idle = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: false }]]);
  assert.deepEqual(watch({ seen: idle, observed: shell, ends: new Set(['a']), now: later }).gone.size, 0);
  assert.deepEqual(watch({ seen: idle, exited: new Set(['w1:p1']), ends: new Set(['a']), now: later }).gone.size, 0);
  assert.deepEqual(watch({ seen: new Map(), observed: shell, ends: new Set(['a']), now: later }).confirmed, []);
});

test('expiry cleanup is never reclassified as a hand close or program exit, including a pending confirmation', () => {
  const seen = new Map([['a', { pane_id: 'w1:p1', terminal_id: 't1', running: true }]]);
  const gone = new Map([['a', { ...seen.get('a'), reason: 'pane_closed', at: 0 }]]);
  for (const exited of [new Set(), new Set(['w1:p1'])]) {
    const r = watchPanes({ seen, gone, observed: [], exited, ends: new Set(['a']), ignored: new Set(['a']), now: CONFIRM_MS * 2 });
    assert.deepEqual(r.confirmed, []);
    assert.equal(r.seen.size, 0);
    assert.equal(r.gone.size, 0);
  }
});

test('expiry intent blocks stale generic retire changes and registration of its held pane', () => {
  const result = run({
    ignored: new Set([CTO.id]), held: new Set(['w8:p1']),
    removed: { '/agents/cto': 1 }, closed: { [CTO.id]: { pane_id: 'w8:p1' } }, exits: { [CTO.id]: { pane_id: 'w8:p1' } },
  });
  assert.deepEqual(result.changes, []);
});
