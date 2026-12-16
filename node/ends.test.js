const test = require('node:test');
const assert = require('node:assert/strict');
const { watch: watchEnds, unobserved, keepEnded, released, pruneRemoved, KEEP_REMOVED_MS, CONFIRM_MS } = require('./ends');

const CTO = { id: 'a-cto', name: 'CTO', space_slug: 'work', kind: 'omp', cwd: '/agents/cto', reports_to: null };
const row = (over) => ({ ...CTO, ...over });
const inst = (over) => ({ id: 'w2:p1', workspace_id: 'w2', workspace_label: 'notes', cwd: '/home/alice/notes', kind: 'omp', name: null, status: 'idle', session_id: 'S1', ...over });

test('ended: kept while its agent is desired; a program\'s end only while that still retires the agent', () => {
  const closed = { 'a-cto': { instance_id: 'w1:p1', cause: 'owner', reason: 'closed', at: 5 } };
  assert.deepEqual(keepEnded({ ...closed, 'a-gone': { instance_id: 'w9:p1', cause: 'owner', reason: 'closed', at: 5 } }, [CTO], new Set()), closed);
  const exited = { 'a-cto': { instance_id: 'w1:p1', cause: 'program', reason: 'exited', at: 5 } };
  assert.deepEqual(keepEnded(exited, [CTO], new Set(['a-cto'])), exited);
  assert.deepEqual(keepEnded(exited, [CTO], new Set()), {}); // someone turned relaunch_on_exit back on
  assert.deepEqual(keepEnded(exited, [], new Set(['a-cto'])), {});
  const settled = { 'a-cto': { instance_id: 't1', cause: 'owner', reason: 'settled', at: 5 } };
  assert.deepEqual(keepEnded(settled, [row({ relaunch_on_exit: true })], new Set()), {});
});

test('released: an instance whose agent left desired while running there is held until that agent exits', () => {
  const running = (o) => inst({ id: 'w2:p1', uid: 't1', ...o });
  const bindings = { 'a-gone': { instance_id: 'w2:p1' }, 'a-cto': { instance_id: 'w1:p1' } };
  let let_go = released({}, { bindings, agents: [CTO], observed: [running(), inst({ id: 'w1:p1' })] });
  assert.deepEqual(let_go, { 'w2:p1': 't1' });                                              // retired; CTO still desired
  let_go = released(let_go, { bindings: {}, agents: [CTO], observed: [running()] });        // bindings no longer name it
  assert.deepEqual(let_go, { 'w2:p1': 't1' });
  assert.deepEqual(released(let_go, { bindings: {}, agents: [CTO], observed: [running({ kind: null })] }), {}); // it exited
  assert.deepEqual(released(let_go, { bindings: {}, agents: [CTO], observed: [running({ uid: 't2' })] }), {});  // another terminal
  assert.deepEqual(released(let_go, { bindings: {}, agents: [CTO], observed: [] }), {});     // instance gone
  // a host without uids (a thread is its own identity): held by id alone
  const thread = inst({ id: 'T1', uid: null });
  assert.deepEqual(released({}, { bindings: { 'a-gone': { instance_id: 'T1' } }, agents: [], observed: [thread] }), { T1: null });
  assert.deepEqual(released({ T1: null }, { bindings: {}, agents: [], observed: [thread] }), { T1: null });
  // takeover: old duplicate left desired while a surviving desired agent is now bound to the same instance_id
  assert.deepEqual(released({}, {
    bindings: { 'a-dup': { instance_id: 'T1' }, 'a-cto': { instance_id: 'T1' } },
    agents: [CTO],
    observed: [thread],
  }), {});
  // an instance previously in released is dropped once a desired agent binds to it
  assert.deepEqual(released({ T1: null }, {
    bindings: { 'a-cto': { instance_id: 'T1' } },
    agents: [CTO],
    observed: [thread],
  }), {});
  // same-node rebind: old instance detached by server rebind is placed in released while new instance stays active
  const thread2 = inst({ id: 'T2', uid: null });
  assert.deepEqual(released({ T1: null }, {
    bindings: { 'a-cto': { instance_id: 'T2' } },
    agents: [CTO],
    observed: [thread, thread2],
  }), { T1: null });
  // A pane moved to another workspace keeps its terminal uid. The reused pane id is a different instance.
  assert.deepEqual(released(let_go, { bindings: {}, agents: [], observed: [running({ id: 'w3:p1' }), running({ uid: 't2' })] }), { 'w3:p1': 't1' });
});

test('removed paths: kept while a desired agent is in them, for at most 7 days', () => {
  const now = 10 * KEEP_REMOVED_MS;
  const agents = [row({ cwd: '/w/a/sub' })];
  const at = (t) => ({ at: t, reason: 'worktree_removed' });
  assert.deepEqual(pruneRemoved({ '/w/a': at(now - 1000), '/w/b': at(now - 1000), '/w/a/sub/x': at(now) }, agents, now), { '/w/a': at(now - 1000) });
  assert.deepEqual(pruneRemoved({ '/w/a': at(now - KEEP_REMOVED_MS) }, agents, now), {});
  assert.deepEqual(pruneRemoved({ '/w/a': at(now) }, [row({ cwd: '/w/ab' })], now), {});
});

test('unobserved: the agents whose bound instance the host no longer shows, for a host that keeps a record to explain', () => {
  const agents = [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' }), row({ id: 'd' })];
  const bindings = { a: { instance_id: 'T1' }, b: { instance_id: 'T2' }, d: { instance_id: 'T4' }, gone: { instance_id: 'T9' } };
  const observed = [inst({ id: 'T1' })];
  assert.deepEqual(unobserved({ bindings, agents, observed }), [{ agent_id: 'b', instance_id: 'T2' }, { agent_id: 'd', instance_id: 'T4' }]); // c was never bound
  assert.deepEqual(unobserved({ bindings, agents, observed, skip: new Set(['d']) }), [{ agent_id: 'b', instance_id: 'T2' }]);
  assert.deepEqual(unobserved({ bindings, agents, observed: [...observed, inst({ id: 'T2' }), inst({ id: 'T4' })] }), []);
});

const watch = (o) => watchEnds({ gone: new Map(), observed: [], exited: new Set(), ...o });
const at = (id, uid, kind = 'omp') => ({ id, uid, kind });

test('hand close: a seen pane missing from two observations CONFIRM_MS apart, with no exit announced', () => {
  const seen = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true }], ['b', { instance_id: 'w2:p1', uid: 't2', running: true }]]);
  const step = (s, gone, now, ends = new Set()) => watch({ seen: s, gone, observed: [at('w2:p1', 't2')], ends, now });
  for (const ends of [new Set(), new Set(['a'])]) {                                     // the same whatever relaunch_on_exit
    const first = step(seen, new Map(), 1000, ends);
    assert.deepEqual(first.confirmed, []);
    assert.deepEqual([...first.gone], [['a', { instance_id: 'w1:p1', uid: 't1', running: true, reason: 'closed', at: 1000 }]]);
    assert.deepEqual([...first.seen.keys()], ['a', 'b']);                                // still watched until confirmed
    assert.deepEqual(step(first.seen, first.gone, 1000 + CONFIRM_MS - 1, ends).confirmed, []); // too soon
    const second = step(first.seen, first.gone, 1000 + CONFIRM_MS, ends);
    assert.deepEqual(second.confirmed, [{ agent_id: 'a', instance_id: 'w1:p1', cause: 'owner', reason: 'closed' }]);
    assert.deepEqual([...second.seen.keys()], ['b']);
    assert.equal(second.gone.size, 0);
  }
});

test('hand close: not when the pane comes back, keeps its terminal under a new pane id, or herdr announced its exit', () => {
  const seen = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true }]]);
  const gone = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true, reason: 'closed', at: 0 }]]);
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
  const seen = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true }]]);
  const ends = new Set(['a']);
  // quit, the pane stays (a plain shell)
  const first = watch({ seen, observed: [at('w1:p1', 't1', null)], ends, now: 1000 });
  assert.deepEqual([first.confirmed, [...first.gone]], [[], [['a', { instance_id: 'w1:p1', uid: 't1', running: true, reason: 'exited', at: 1000 }]]]);
  assert.deepEqual(watch({ seen: first.seen, gone: first.gone, observed: [at('w1:p1', 't1', null)], ends, now: 1000 + CONFIRM_MS - 1 }).confirmed, []);
  const second = watch({ seen: first.seen, gone: first.gone, observed: [at('w1:p1', 't1', null)], ends, now: 1000 + CONFIRM_MS });
  assert.deepEqual([second.confirmed, second.gone.size, second.seen.size], [[{ agent_id: 'a', instance_id: 'w1:p1', cause: 'program', reason: 'exited' }], 0, 0]);
  // its pane died (pane.exited) and herdr removed it; the exit stays an exit once herdr forgets the pane
  const died = watch({ seen, exited: new Set(['w1:p1']), ends, now: 1000 });
  assert.deepEqual([...died.gone.values()].map((g) => g.reason), ['exited']);
  assert.deepEqual(watch({ seen: died.seen, gone: died.gone, ends, now: 1000 + CONFIRM_MS }).confirmed, [{ agent_id: 'a', instance_id: 'w1:p1', cause: 'program', reason: 'exited' }]);
  // the shell first, then the pane gone with the exit announced: one exit, timed from the first look
  assert.deepEqual(watch({ seen: first.seen, gone: first.gone, exited: new Set(['w1:p1']), ends, now: 1000 + CONFIRM_MS }).confirmed,
    [{ agent_id: 'a', instance_id: 'w1:p1', cause: 'program', reason: 'exited' }]);
});

test('exit: not when started again in time, relaunched on exit, never seen running this run, or nothing seen', () => {
  const seen = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true }]]);
  const gone = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true, reason: 'exited', at: 0 }]]);
  const later = CONFIRM_MS * 2;
  const again = watch({ seen, gone, observed: [at('w1:p1', 't1')], ends: new Set(['a']), now: later });
  assert.deepEqual([again.confirmed, again.gone.size, [...again.seen.keys()]], [[], 0, ['a']]);
  const shell = [at('w1:p1', 't1', null)];
  const relaunched = watch({ seen, observed: shell, now: later });                       // relaunch_on_exit: reconcile holds it
  assert.deepEqual([relaunched.confirmed, relaunched.gone.size, [...relaunched.seen.keys()]], [[], 0, ['a']]);
  assert.deepEqual(watch({ seen, exited: new Set(['w1:p1']), now: later }).seen.size, 0); // relaunch_on_exit, pane died: relaunched
  // a shell already when this run first saw it (a restarted herdr or client): reconcile holds and relaunches it
  const idle = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: false }]]);
  assert.deepEqual(watch({ seen: idle, observed: shell, ends: new Set(['a']), now: later }).gone.size, 0);
  assert.deepEqual(watch({ seen: idle, exited: new Set(['w1:p1']), ends: new Set(['a']), now: later }).gone.size, 0);
  assert.deepEqual(watch({ seen: new Map(), observed: shell, ends: new Set(['a']), now: later }).confirmed, []);
});

test('expiry cleanup is never reclassified as a hand close or program exit, including a pending confirmation', () => {
  const seen = new Map([['a', { instance_id: 'w1:p1', uid: 't1', running: true }]]);
  const gone = new Map([['a', { ...seen.get('a'), reason: 'closed', at: 0 }]]);
  for (const exited of [new Set(), new Set(['w1:p1'])]) {
    const r = watchEnds({ seen, gone, observed: [], exited, ends: new Set(['a']), ignored: new Set(['a']), now: CONFIRM_MS * 2 });
    assert.deepEqual(r.confirmed, []);
    assert.equal(r.seen.size, 0);
    assert.equal(r.gone.size, 0);
  }
});
