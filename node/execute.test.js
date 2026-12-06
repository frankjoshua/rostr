'use strict';
// The engine's executor against a scripted host: what it does itself, what it asks of a host, and the books it
// keeps from the answers. Nothing here is any host's own; herdr's launch, close and sleep are in node/hosts/herdr.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execute } = require('./execute');

const A = 'agent-a', B = 'agent-b';
const instance = (over = {}) => ({ id: 'i1', uid: 'u1', kind: 'claude', name: 'cio', cwd: '/a', status: 'idle', session_id: 'S1', ...over });
// A host that answers from `answers` ({method: value | (…args) => value}) and records what it was asked.
function scripted(answers = {}, instances = []) {
  const asked = [];
  const host = { asked, observe: async () => { asked.push('observe'); return { instances }; } };
  for (const [method, answer] of Object.entries(answers)) {
    host[method] = async (...args) => {
      asked.push(`${method} ${args[0].id}`);
      return typeof answer === 'function' ? answer(...args) : answer;
    };
  }
  return host;
}
const run = (actions, host, over = {}) => execute(actions, {
  host, snapshot: { instances: [] }, desired: [], bindings: {}, backoff: {}, clock: () => 0, sleep: async () => {}, ...over,
});
const launch = { type: 'launch', id: A, name: 'cio', kind: 'claude', cwd: '/a', argv: ['cl'], resume_args: [] };

test('bind takes the uid the snapshot shows; unbind, record_session, hold and release are the engine\'s own', async () => {
  const host = scripted();
  const r = await run([
    { type: 'unbind', id: 'old' },
    { type: 'bind', id: A, instance_id: 'i1' },
    { type: 'bind', id: B, instance_id: 'i2' },
    { type: 'record_session', id: A, session_id: 'S1' },
    { type: 'hold', id: B },
    { type: 'release', id: 'kept' },
  ], host, {
    snapshot: { instances: [instance(), instance({ id: 'i2', uid: null })] }, clock: () => 1_000,
    bindings: { old: { instance_id: 'i9' } }, backoff: { kept: { until: 5, fails: 2 } },
  });
  assert.deepEqual(r.bindings, { [A]: { instance_id: 'i1', uid: 'u1' }, [B]: { instance_id: 'i2' } });
  assert.deepEqual(r.sessions, [{ agent_id: A, session_id: 'S1' }]);
  assert.deepEqual(r.backoff, { [B]: { until: 21_000, fails: 0, held: true } });
  assert.deepEqual([r.results, r.wakeRequests, host.asked], [[], [], []]); // the host was asked nothing
});

test('rename and relabel: the host does it, the engine reports what it was called in the end', async () => {
  const host = scripted({ rename: (a) => (a.name === 'cio' ? { name: 'cio-2', reason: 'name_taken' } : { name: a.name }), relabel: undefined });
  const r = await run([
    { type: 'rename', id: A, instance_id: 'i1', name: 'cio' },
    { type: 'rename', id: B, instance_id: 'i2', name: 'ops' },
    { type: 'relabel', id: A, workspace_id: 'w1', label: 'cio' },
  ], host);
  assert.deepEqual(r.results, [
    { agent_id: A, type: 'renamed', detail: { instance_id: 'i1', name: 'cio-2', wanted: 'cio', reason: 'name_taken' } },
    { agent_id: B, type: 'renamed', detail: { instance_id: 'i2', name: 'ops' } },
    { agent_id: A, type: 'relabeled', detail: { workspace_id: 'w1', label: 'cio' } },
  ]);
});

test('a refused rename or relabel is logged, not reported, and later actions still run', async () => {
  const logs = [];
  const host = scripted({ rename: () => { throw new Error('no such instance'); }, relabel: undefined });
  const r = await run([{ type: 'rename', id: A, instance_id: 'i1', name: 'cio' }, { type: 'relabel', id: A, workspace_id: 'w1', label: 'cio' }], host, { log: (m) => logs.push(m) });
  assert.deepEqual(logs, [`rename ${A} failed: no such instance`]);
  assert.deepEqual(r.results.map((x) => x.type), ['relabeled']);
});

test('a launch that started: bound, back-off cleared, a new session recorded; launched, resumed or continued by what was known', async () => {
  const started = { instance_id: 'i7', workspace_id: 'w7', name: 'cio', session_id: 'NEW' };
  const fresh = await run([launch], scripted({ launch: started }), { backoff: { [A]: { until: 0, fails: 3 } } });
  assert.deepEqual(fresh.bindings, { [A]: { instance_id: 'i7' } });
  assert.deepEqual(fresh.backoff, {});
  assert.deepEqual(fresh.sessions, [{ agent_id: A, session_id: 'NEW' }]);
  assert.deepEqual(fresh.results, [{ agent_id: A, type: 'launched', detail: { instance_id: 'i7', workspace_id: 'w7', name: 'cio' } }]);

  const resume = { ...launch, argv: ['cl', '--resume', 'S1'], resume_args: ['--resume', 'S1'] };
  const known = { desired: [{ id: A, session_id: 'S1' }] };
  const same = await run([resume], scripted({ launch: { ...started, session_id: 'S1' } }), known);
  assert.deepEqual(same.results[0], { agent_id: A, type: 'resumed', detail: { instance_id: 'i7', workspace_id: 'w7', name: 'cio', session_changed: false } });
  assert.deepEqual(same.sessions, []); // the session it already had
  const moved = await run([resume], scripted({ launch: started }), known);
  assert.equal(moved.results[0].detail.session_changed, true);
  assert.deepEqual(moved.sessions, [{ agent_id: A, session_id: 'NEW' }]);
  // the resume exited at once and the host started the agent without it
  const retried = await run([resume], scripted({ launch: { ...started, fresh: true } }), known);
  assert.deepEqual(retried.results[0], { agent_id: A, type: 'launched', detail: { instance_id: 'i7', workspace_id: 'w7', name: 'cio', resume_failed: 'S1' } });
  // no session recorded: rostr cannot tell a continue from a fresh start
  const cont = { ...launch, argv: ['cl', '--continue'], resume_args: ['--continue'] };
  assert.deepEqual((await run([cont], scripted({ launch: started }))).results[0].detail, { instance_id: 'i7', workspace_id: 'w7', name: 'cio', continued: true });
  assert.equal((await run([cont], scripted({ launch: { ...started, fresh: true } }))).results[0].detail.resume_failed, '--continue');
});

test('a launch that failed: unbound, back-off 30 s doubling to a 10 min cap, the instance its program may still run in kept', async () => {
  const failed = (answer, backoff = {}) => run([launch], scripted({ launch: answer }), { backoff, bindings: { [A]: { instance_id: 'gone' } } });
  let r = await failed({ failed: 'no claude agent detected within 90 s', instance_id: 'i7', running: true });
  assert.deepEqual(r.backoff[A], { until: 30_000, fails: 1, instance_id: 'i7' });
  assert.equal(r.bindings[A], undefined);
  assert.deepEqual(r.results, [{ agent_id: A, type: 'launch_failed', detail: { instance_id: 'i7', error: 'no claude agent detected within 90 s', retry_at: '1970-01-01T00:00:30.000Z' } }]);
  r = await failed({ failed: 'claude exited before it was detected', instance_id: 'i7' }, { [A]: { until: 0, fails: 1, instance_id: 'i7' } });
  assert.deepEqual(r.backoff[A], { until: 60_000, fails: 2 }); // it ended: nothing is left running there
  r = await failed({ failed: 'x' }, { [A]: { until: 0, fails: 6 } });
  assert.deepEqual([r.backoff[A], r.results[0].detail.instance_id], [{ until: 600_000, fails: 7 }, null]);
  // the host threw: the same failure, in no instance; and a host that started nothing says nothing
  r = await run([launch, { type: 'bind', id: B, instance_id: 'i2' }], scripted({ launch: () => { throw new Error('invalid folder'); } }));
  assert.deepEqual(r.results[0].detail, { instance_id: null, error: 'invalid folder', retry_at: '1970-01-01T00:00:30.000Z' });
  assert.deepEqual(r.bindings, { [B]: { instance_id: 'i2' } }); // later actions still run
  r = await run([launch], scripted({ launch: undefined }), { bindings: { [A]: { instance_id: 'i1' } } });
  assert.deepEqual([r.results, r.bindings, r.backoff], [[], { [A]: { instance_id: 'i1' } }, {}]);
});

test('what a host method may read and ask of the engine while it works', async () => {
  const desired = [{ id: A, session_id: 'S1', expires_at: new Date(500).toISOString() }];
  let now = 0;
  let seen;
  const snapshot = { instances: [instance()], extra: 'the host\'s own' };
  await run([{ type: 'bind', id: B, instance_id: 'i1' }, launch, { ...launch, id: B }], scripted({ launch: (a, pass) => {
    if (a.id === A) { pass.scratch.placed = 'i7'; return undefined; }
    seen = { snapshot: pass.snapshot, agent: pass.agent(A), gone: pass.agent('nobody'), expired: [pass.expired(pass.agent(A)), (now = 500, pass.expired(pass.agent(A)))],
      bindings: pass.bindings(), backoff: pass.backoff(B), now: pass.clock(), waitMs: pass.waitMs, pollMs: pass.pollMs, scratch: pass.scratch.placed };
    return undefined;
  } }), { snapshot, desired, clock: () => now, backoff: { [B]: { until: 9, fails: 1 } }, pollMs: 500 });
  assert.deepEqual(seen, {
    snapshot, agent: desired[0], gone: undefined, expired: [false, true],
    bindings: { [B]: { instance_id: 'i1', uid: 'u1' } }, // as bound so far in this pass
    backoff: { until: 9, fails: 1 }, now: 500, waitMs: 90_000, pollMs: 500,
    scratch: 'i7', // the host's own, kept from one action of the pass to the next
  });
});

test('nothing is done for an agent that left desired or whose deadline passed, but its expiry', async () => {
  const expired = { id: A, expires_at: new Date(1000).toISOString() };
  const all = [{ type: 'bind', id: A, instance_id: 'i1' }, launch, { type: 'rename', id: A, instance_id: 'i1', name: 'x' }, { type: 'sleep', id: A }, { type: 'wake', id: A }];
  for (const getAgent of [() => undefined, () => expired]) {
    const host = scripted({ launch: {}, rename: {}, sleep: {}, wake: {} });
    const r = await run(all, host, { getAgent, clock: () => 1000 });
    assert.deepEqual([host.asked, r.bindings, r.results], [[], {}, []]);
  }
});

const at = new Date(1000).toISOString();
const expire = { type: 'expire', id: A, expires_at: at, instance_id: 'i1', identity: { kind: 'claude', name: 'cio', cwd: '/a', session_id: 'S1', uid: 'u1' } };
const expiring = (host, over = {}) => run([expire], host, { clock: () => 1000, desired: [{ id: A, expires_at: at }], bindings: { [A]: { instance_id: 'i1', uid: 'u1' } }, ...over });

test('expiry on a host that closes: the engine verifies the instance is still that agent\'s and no one else\'s, then the host closes it', async () => {
  let closed = null;
  const host = scripted({ close: (a, inst, pass) => { pass.closing(a); closed = inst; } }, [instance(), instance({ id: 'i2', uid: 'u2', session_id: 'S2' })]);
  const saved = [];
  const r = await expiring(host, { beforeExpire: (backoff) => saved.push(structuredClone(backoff)) });
  assert.deepEqual(host.asked, ['observe', `close ${A}`]);
  assert.equal(closed.id, 'i1');
  // the reason is on disk before the step that cannot be undone
  assert.deepEqual(saved, [{ [A]: { expiring: { expires_at: at, instance_id: 'i1' } } }]);
  assert.deepEqual(r.bindings, {});
  assert.deepEqual(r.results, [{ agent_id: A, type: 'expired', detail: { expires_at: at, instance_id: 'i1' } }]);
});

test('expiry refuses an instance that is no longer the agent\'s: another uid, name, kind, folder or session, a session shown twice, another agent bound there', async () => {
  const refused = async (instances, over) => {
    const host = scripted({ close: () => {} }, instances);
    const logs = [];
    const r = await expiring(host, { log: (m) => logs.push(m), ...over });
    assert.deepEqual(host.asked, ['observe'], 'nothing is closed');
    assert.deepEqual(r.results.map((x) => [x.type, x.detail.instance_id]), [['expire_failed', 'i1']]);
    assert.deepEqual(r.bindings[A], { instance_id: 'i1', uid: 'u1' }); // it stays bound: the next pass tries again
    assert.equal(logs.length, 1);
    return r.results[0].detail.error;
  };
  for (const change of [{ uid: 'u9' }, { name: 'someone-else' }, { kind: 'omp' }, { cwd: '/b' }, { session_id: 'S9' }]) {
    assert.match(await refused([instance(change)]), /no longer has the expired agent's identity/);
  }
  assert.match(await refused([instance({ kind: null, name: null, status: null, session_id: null, uid: 'u9' })]), /identity/); // a shell of another terminal
  assert.match(await refused([instance(), instance({ id: 'i2', uid: 'u2' })]), /session is now present in several instances/);
  assert.match(await refused([instance()], { bindings: { [A]: { instance_id: 'i1', uid: 'u1' }, [B]: { instance_id: 'i1' } } }), /bound to another agent/);
});

test('expiry verifies against what the engine sees: an instance showing the agent\'s sleep screen is compared as it was planned, whatever the host still says ran there', async () => {
  // the host still lists the program that ran there before the screen replaced it
  const stale = instance({ kind: 'omp', name: 'cio', session_id: 'S1' });
  const screen = { ...stale, kind: null, name: null, status: 'asleep', session_id: null, asleep: { agent_id: A, asleep_at: at } };
  const asleep = { ...expire, identity: { kind: null, name: null, cwd: '/a', session_id: null, uid: 'u1' } };
  const ctx = { clock: () => 1000, desired: [{ id: A, expires_at: at }], bindings: { [A]: { instance_id: 'i1', uid: 'u1' } } };
  let closed = null;
  const host = scripted({ close: (a, inst) => { closed = inst; } }, [stale]);
  const r = await run([asleep], host, { ...ctx, observe: async () => [screen] });
  assert.deepEqual([host.asked, closed, r.results[0].type], [[`close ${A}`], screen, 'expired']);
  // without the engine's view the two would never compare equal, and the agent would never expire
  const raw = scripted({ close: () => {} }, [stale]);
  assert.equal((await run([asleep], raw, ctx)).results[0].type, 'expire_failed');
  // woken meanwhile (its program runs there again): not what was planned, so nothing is closed this pass
  const woken = scripted({ close: () => {} }, [stale]);
  assert.equal((await run([asleep], woken, { ...ctx, observe: async () => [stale] })).results[0].type, 'expire_failed');
});

test('expiry: when the reason cannot be written first, nothing is closed and the agent stays bound', async () => {
  let closed = false;
  const host = scripted({ close: (a, inst, pass) => { pass.closing(a); closed = true; } }, [instance()]);
  const r = await expiring(host, { beforeExpire: () => { throw new Error('disk full'); } });
  assert.equal(closed, false);
  assert.deepEqual(r.results.map((x) => [x.type, x.detail.error]), [['expire_failed', 'disk full']]);
  assert.deepEqual(r.bindings, { [A]: { instance_id: 'i1', uid: 'u1' } });
  // the intent stays with the engine, so the next pass still treats the agent as expiring and tries again
  assert.deepEqual(r.backoff[A].expiring, { expires_at: at, instance_id: 'i1' });
  const again = scripted({ close: (a, inst, pass) => { pass.closing(a); closed = true; } }, [instance()]);
  const done = await expiring(again, { bindings: r.bindings, backoff: r.backoff });
  assert.deepEqual([closed, done.results[0].type, done.bindings], [true, 'expired', {}]);
});

test('expiry: an instance already gone, or an agent that never had one, is expired without a close; a moved deadline cancels it', async () => {
  const gone = scripted({ close: () => {} }, []);
  assert.deepEqual((await expiring(gone)).results.map((x) => x.type), ['expired']);
  assert.deepEqual(gone.asked, ['observe']);
  const never = scripted({ close: () => {} });
  const r = await run([{ ...expire, instance_id: null, identity: null }], never, { clock: () => 1000, desired: [{ id: A, expires_at: at }] });
  assert.deepEqual([never.asked, r.results[0].detail], [[], { expires_at: at, instance_id: null }]);
  const moved = scripted({ close: () => {} }, [instance()]);
  const later = await expiring(moved, { getAgent: () => ({ id: A, expires_at: new Date(2000).toISOString() }) });
  assert.deepEqual([moved.asked, later.results, later.bindings], [[], [], { [A]: { instance_id: 'i1', uid: 'u1' } }]);
  // reconcile found the expiry unsafe (a conflict): it carries the error and nothing is looked at
  const unsafe = scripted({ close: () => {} }, [instance()]);
  const failed = await run([{ ...expire, error: 'the agent is in several instances' }], unsafe, { clock: () => 1000, desired: [{ id: A, expires_at: at }] });
  assert.deepEqual([unsafe.asked, failed.results[0].type, failed.results[0].detail.error], [[], 'expire_failed', 'the agent is in several instances']);
});

test('expiry on a host that cannot close: the agent is reported expired and keeps its binding, so its instance is let go, not registered again', async () => {
  const host = scripted({}, [instance()]);
  const r = await expiring(host);
  assert.deepEqual(host.asked, []); // nothing is looked at: there is nothing to verify before doing nothing
  assert.deepEqual(r.results, [{ agent_id: A, type: 'expired', detail: { expires_at: at, instance_id: 'i1' } }]);
  assert.deepEqual(r.bindings, { [A]: { instance_id: 'i1', uid: 'u1' } });
  assert.deepEqual(r.backoff, {});
});

const asleepAt = new Date(10_000).toISOString();
const sleeper = { id: A, name: 'cio', kind: 'omp', cwd: '/a', enabled: true, asleep_at: asleepAt };
const sleep = { type: 'sleep', id: A, name: 'cio', kind: 'omp', cwd: '/a', instance_id: 'i1', uid: 'u1', asleep_at: asleepAt };

test('sleep: the host says what became of it; the engine binds the screen, records an abort as a wake, or books the launch it ended in', async () => {
  const ctx = (over = {}) => ({ desired: [sleeper], bindings: { [A]: { instance_id: 'i1' } }, backoff: { [A]: { until: 5, fails: 1 } }, ...over });
  const screen = await run([sleep], scripted({ sleep: { instance_id: 'i1', uid: 'u1' } }), ctx());
  assert.deepEqual([screen.bindings, screen.backoff, screen.results, screen.wakeRequests], [{ [A]: { instance_id: 'i1', uid: 'u1' } }, {}, [], []]);

  const wakes = [];
  const recordWake = (id, asleep_at, reason) => { wakes.push([id, asleep_at, reason]); return { asleep_at, woke_at: 'now', reason }; };
  const aborted = await run([sleep], scripted({ sleep: { aborted: 'activity' } }), ctx({ recordWake }));
  assert.deepEqual(wakes, [[A, asleepAt, 'activity']]); // on disk first: the screen and the loop outlive each other
  assert.deepEqual(aborted.wakeRequests, [{ agent_id: A, asleep_at: asleepAt, reason: 'activity' }]);
  assert.deepEqual(aborted.bindings, { [A]: { instance_id: 'i1' } });

  const woke = await run([sleep], scripted({ sleep: { launched: { instance_id: 'i1', workspace_id: 'w1', name: 'cio', session_id: 'S1' } } }), ctx());
  assert.deepEqual(woke.results.map((x) => x.type), ['launched']);
  const failed = await run([sleep], scripted({ sleep: { launched: { failed: 'omp exited before it was detected', instance_id: 'i1' } } }), ctx());
  assert.deepEqual([failed.results[0].type, failed.bindings, failed.backoff[A].fails], ['launch_failed', {}, 2]);
  const nothing = await run([sleep], scripted({ sleep: undefined }), ctx());
  assert.deepEqual([nothing.bindings, nothing.results], [{ [A]: { instance_id: 'i1' } }, []]);
});

test('sleep: the host is not asked once the agent woke, went to sleep again or moved folder; what it may ask is the engine\'s to answer', async () => {
  for (const now of [{ ...sleeper, asleep_at: null }, { ...sleeper, asleep_at: new Date(20_000).toISOString() }, { ...sleeper, cwd: '/b' }]) {
    const host = scripted({ sleep: { instance_id: 'i1', uid: 'u1' } });
    await run([sleep], host, { getAgent: () => now });
    assert.deepEqual(host.asked, []);
  }
  const asked = [];
  let agentSeen;
  await run([sleep], scripted({ sleep: (a, agent, pass) => {
    agentSeen = agent;
    asked.push(pass.sleepAfter(), pass.channelsDetached(a.id, { id: 'i1' }), pass.persistDesired());
  } }), {
    desired: [sleeper], sleepAfter: () => '30m', persistDesired: () => 'saved',
    channelsDetached: (id, inst) => `${id} ${inst.id}`,
  });
  assert.deepEqual([agentSeen, asked], [sleeper, ['30m', `${A} i1`, 'saved']]);
});

test('wake: the launch it ended in is booked like any other; a screen that is not there is nothing to do', async () => {
  const wake = { type: 'wake', id: A, name: 'cio', kind: 'omp', cwd: '/a', instance_id: 'i1', uid: 'u1', resume_args: ['--resume=S1'], argv: ['omp', '--resume=S1'] };
  const awake = { desired: [{ ...sleeper, asleep_at: null, session_id: 'S1' }], bindings: { [A]: { instance_id: 'i1', uid: 'u1' } } };
  const r = await run([wake], scripted({ wake: { launched: { instance_id: 'i1', workspace_id: 'w1', name: 'cio', session_id: 'S1' } } }), awake);
  assert.deepEqual(r.results, [{ agent_id: A, type: 'resumed', detail: { instance_id: 'i1', workspace_id: 'w1', name: 'cio', session_changed: false } }]);
  assert.deepEqual(r.bindings, { [A]: { instance_id: 'i1' } });
  const none = await run([wake], scripted({ wake: undefined }), awake);
  assert.deepEqual([none.results, none.bindings], [[], awake.bindings]);
});
