const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcile } = require('./reconcile');

const NOW = 1_000_000;
// Agent ids are UUIDv7 in production; reconcile only needs them to be distinct strings.
const agent = (o = {}) => ({
  id: 'id-cio', name: 'cio', kind: 'claude', cwd: '/a/cio', launch: ['cl'], env: {},
  workspace_label: 'cio', session_id: null, resume: true,
  enabled: true, ...o,
});
const pane = (o = {}) => ({
  id: 'w1:p1', workspace_id: 'w1', workspace_label: 'cio', cwd: '/a/cio',
  kind: 'claude', name: 'cio', status: 'idle', session_id: 'S1', ...o,
});
const run = (d, o, b = {}, opts = {}) => reconcile(d, o, b, { now: NOW, backoff: {}, ...opts });
const types = (r) => r.actions.map((a) => a.type);

test('rule 1: valid binding matches, nothing to do', () => {
  const r = run([agent({ session_id: 'S1' })], [pane()], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.matches, { 'id-cio': 'w1:p1' });
});

test('rule 1: valid binding to an unnamed pane → rename only', () => {
  const r = run([agent({ session_id: 'S1' })], [pane({ id: 'w9:p1', workspace_id: 'w9', name: null, session_id: 'S1' })], { 'id-cio': { instance_id: 'w9:p1' } });
  assert.deepEqual(types(r), ['rename']);
});

test('rule 1: binding to a pane whose cwd changed is dropped', () => {
  const r = run([agent()], [pane({ cwd: '/other', name: 'cio' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['unbind', 'launch']);
  assert.deepEqual(r.actions[0], { type: 'unbind', id: 'id-cio' });
});

test('rule 1: binding whose pane is gone is unbound and agent relaunched', () => {
  const r = run([agent()], [], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['unbind', 'launch']);
});

test('held: no launch until the hold ends (also when the pane closed meanwhile), then launch', () => {
  const held = (until) => ({ backoff: { 'id-cio': { until, fails: 0, held: true } } });
  assert.deepEqual(run([agent()], [], {}, held(NOW + 1)).actions, []);
  assert.deepEqual(types(run([agent()], [], {}, held(NOW))), ['launch']);
  const exited = [pane({ status: 'exited' })], bound = { 'id-cio': { instance_id: 'w1:p1' } };
  assert.ok(!types(run([agent({ session_id: 'S1' })], exited, bound, held(NOW + 1))).includes('launch'));
  assert.ok(types(run([agent({ session_id: 'S1' })], exited, bound, held(NOW))).includes('launch'));
});

test('held agent seen running again (restarted by hand) → release the hold', () => {
  const r = run([agent({ session_id: 'S1' })], [pane()], {}, { backoff: { 'id-cio': { until: NOW + 1, fails: 0, held: true } } });
  assert.deepEqual(r.actions, [{ type: 'bind', id: 'id-cio', instance_id: 'w1:p1' }, { type: 'release', id: 'id-cio' }]);
});

test('rule 1: binding is keyed by id, so a changed herdr name keeps the pane and renames it', () => {
  const r = run([agent({ name: 'chief', session_id: 'S1' })], [pane({ name: 'cio' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(r.matches, { 'id-cio': 'w1:p1' });
  assert.deepEqual(r.actions, [{ type: 'rename', id: 'id-cio', instance_id: 'w1:p1', name: 'chief' }]);
});

test('rule 2: session_id match beats cwd, produces bind', () => {
  const r = run([agent({ session_id: 'S1' })], [
    pane({ id: 'w1:p1', cwd: '/elsewhere', name: null, session_id: 'S1' }),
    pane({ id: 'w1:p2', name: null, session_id: 'S2' }),
  ]);
  assert.equal(r.matches['id-cio'], 'w1:p1');
  assert.ok(r.actions.some((a) => a.type === 'bind' && a.id === 'id-cio' && a.instance_id === 'w1:p1'));
});

test('rule 3: exactly one pane with same kind+cwd and no other claimant', () => {
  const r = run([agent()], [pane({ name: null, session_id: 'X' })]);
  assert.equal(r.matches['id-cio'], 'w1:p1');
  assert.deepEqual(types(r).sort(), ['bind', 'record_session', 'rename']);
});

test('rule 3: two candidate panes is a conflict, no actions on either', () => {
  const r = run([agent()], [
    pane({ id: 'w1:p1', name: null }),
    pane({ id: 'w1:p2', name: null }),
  ]);
  assert.deepEqual(r.conflicts, [{ id: 'id-cio', instance_ids: ['w1:p1', 'w1:p2'] }]);
  assert.deepEqual(r.actions, []);
  assert.equal(r.matches['id-cio'], undefined);
});

test('rule 3: two desired agents claiming the same cwd → both conflicted, no actions', () => {
  const r = run([agent({ id: 'id-a', name: 'a' }), agent({ id: 'id-b', name: 'b' })], [pane({ name: null })]);
  assert.deepEqual(r.matches, {});
  assert.deepEqual(r.conflicts.map((c) => c.id).sort(), ['id-a', 'id-b']);
  assert.deepEqual(r.actions, []);
});

test('matched, herdr name differs → rename to the herdr name', () => {
  const r = run([agent({ session_id: 'S1' })], [pane({ name: 'wrong' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'rename', id: 'id-cio', instance_id: 'w1:p1', name: 'cio' }]);
});

test('matched, workspace label differs → relabel', () => {
  const r = run([agent({ session_id: 'S1' })], [pane({ workspace_label: 'old' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'relabel', id: 'id-cio', workspace_id: 'w1', label: 'cio' }]);
});

test('two agents in one workspace: a label they agree on is applied; labels that differ leave the workspace as it is', () => {
  const a = agent({ session_id: 'S1', workspace_label: 'app' });
  const b = agent({ id: 'id-b', name: 'b', cwd: '/a/b', session_id: 'S2', workspace_label: 'tools' });
  const bound = { 'id-cio': { instance_id: 'w1:p1' }, 'id-b': { instance_id: 'w1:p2' } };
  const panes = (label) => [pane({ workspace_label: label }), pane({ id: 'w1:p2', cwd: '/a/b', name: 'b', session_id: 'S2', workspace_label: label })];
  // each would rename the workspace back on its turn, whichever label it has now
  for (const label of ['app', 'tools', 'other']) assert.deepEqual(run([a, b], panes(label), bound).actions, [], label);
  assert.deepEqual(types(run([a, { ...b, workspace_label: 'app' }], panes('other'), bound)), ['relabel', 'relabel']);
  // an agent in another workspace has no say
  const far = [pane({ workspace_label: 'old' }), pane({ id: 'w2:p1', workspace_id: 'w2', cwd: '/a/b', name: 'b', session_id: 'S2', workspace_label: 'tools' })];
  assert.deepEqual(run([a, b], far, { ...bound, 'id-b': { instance_id: 'w2:p1' } }).actions, [{ type: 'relabel', id: 'id-cio', workspace_id: 'w1', label: 'app' }]);
});

test('matched, session_id differs → record_session', () => {
  const r = run([agent({ session_id: 'OLD' })], [pane({ session_id: 'NEW' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'record_session', id: 'id-cio', session_id: 'NEW' }]);
});

test('matched, stored session null, pane has one → record_session', () => {
  const r = run([agent({ session_id: null })], [pane()], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'record_session', id: 'id-cio', session_id: 'S1' }]);
});

test('rule 2: two panes with same session_id → conflict', () => {
  const r = run([agent({ session_id: 'S1' })], [
    pane({ id: 'w1:p1', name: null, session_id: 'S1' }),
    pane({ id: 'w1:p2', name: null, session_id: 'S1' }),
  ]);
  assert.deepEqual(r.conflicts, [{ id: 'id-cio', instance_ids: ['w1:p1', 'w1:p2'] }]);
  assert.deepEqual(r.actions, []);
  assert.equal(r.matches['id-cio'], undefined);
});

test('rule 2 conflict not rescued by rule 3', () => {
  const r = run([agent({ session_id: 'S1' })], [
    pane({ id: 'w1:p1', name: null, session_id: 'S1' }),
    pane({ id: 'w1:p2', name: null, session_id: 'S1' }),
    pane({ id: 'w1:p3', name: null, session_id: 'X', cwd: '/a/cio' }),
  ]);
  assert.deepEqual(r.conflicts, [{ id: 'id-cio', instance_ids: ['w1:p1', 'w1:p2'] }]);
  assert.equal(r.matches['id-cio'], undefined);
  assert.ok(r.untracked.some((u) => u.instance_id === 'w1:p3'));
});

test('matched, status exited, enabled → hold first; after the hold, launch with resume args', () => {
  const exited = [pane({ status: 'exited' })], bound = { 'id-cio': { instance_id: 'w1:p1' } };
  assert.deepEqual(run([agent({ session_id: 'S1' })], exited, bound).actions, [{ type: 'hold', id: 'id-cio' }]);
  const r = run([agent({ session_id: 'S1' })], exited, bound, { backoff: { 'id-cio': { until: NOW, fails: 0, held: true } } });
  const launch = r.actions.find((a) => a.type === 'launch');
  assert.equal(launch.id, 'id-cio');
  assert.deepEqual(launch.argv, ['cl', '--resume', 'S1']);
  assert.deepEqual(launch.resume_args, ['--resume', 'S1']);
  assert.equal(launch.workspace_label, 'cio');
});

test('resume with no recorded session → the kind\'s continue-latest args', () => {
  // An agent that never reported a session (no herdr integration when it started) still comes back
  // with its conversation: the most recent session in its folder.
  for (const [kind, launch, tail] of [['claude', ['cl'], ['--continue']], ['omp', ['omp'], ['--continue']],
    ['codex', ['co'], ['resume', '--last']], ['pi', ['pi'], ['--continue']]]) {
    const a = run([agent({ kind, launch })], []).actions[0];
    assert.deepEqual([a.argv, a.resume_args], [[...launch, ...tail], tail], kind);
  }
});

test('matched, status exited, disabled → no hold, no launch', () => {
  const r = run([agent({ enabled: false })], [pane({ status: 'exited' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['record_session']);
});

test('unmatched, enabled → launch; resume=false → no resume args', () => {
  const r = run([agent({ session_id: 'S1', resume: false })], []);
  assert.deepEqual(r.actions, [{
    type: 'launch', id: 'id-cio', name: 'cio', kind: 'claude', cwd: '/a/cio',
    workspace_label: 'cio', argv: ['cl'], resume_args: [], env: {},
  }]);
});

test('unmatched, enabled, in backoff → no launch', () => {
  const r = run([agent()], [], {}, { backoff: { 'id-cio': { until: NOW + 1 } } });
  assert.deepEqual(r.actions, []);
});

test('disabled: never launch, still rename if matched', () => {
  assert.deepEqual(run([agent({ enabled: false })], []).actions, []);
  const r = run([agent({ enabled: false, session_id: 'S1' })], [pane({ name: null })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['rename']);
});

test('observed agents matched to nothing are untracked; shell panes are not', () => {
  const r = run([], [pane({ name: 'stray' }), pane({ id: 'w1:p2', kind: null, name: null, status: null })]);
  assert.deepEqual(r.untracked, [{ instance_id: 'w1:p1', kind: 'claude', name: 'stray', cwd: '/a/cio' }]);
});

test('a pane bound to one agent is not a rule-3 candidate for another', () => {
  const r = run([agent({ id: 'id-a', name: 'a' }), agent({ id: 'id-b', name: 'b', cwd: '/a/cio' })],
    [pane({ name: 'a' })], { 'id-a': { instance_id: 'w1:p1' } });
  assert.equal(r.matches['id-a'], 'w1:p1');
  assert.ok(r.actions.some((x) => x.type === 'launch' && x.id === 'id-b' && x.name === 'b'));
});

const expires = new Date(NOW).toISOString();
test('expiry boundary: unset and future deadlines keep normal behavior; at the deadline only expire, including disabled', () => {
  for (const expires_at of [null, new Date(NOW + 1).toISOString()]) {
    assert.equal(types(run([agent({ expires_at })], []))[0], 'launch');
  }
  for (const enabled of [true, false]) {
    const r = run([agent({ expires_at: expires, enabled, session_id: 'S1', name: 'changed', workspace_label: 'changed' })],
      [pane({ status: 'working' })], { 'id-cio': { instance_id: 'w1:p1' } });
    assert.deepEqual(types(r), ['expire']);
    assert.equal(r.actions[0].instance_id, 'w1:p1');
    assert.equal(r.actions[0].expires_at, expires);
  }
});

test('expiry never claims by cwd alone or a replacement native identity', () => {
  const a = agent({ expires_at: expires, session_id: 'OLD' });
  for (const bindings of [{}, { 'id-cio': { instance_id: 'w1:p1', uid: 't1' } }]) {
    const r = run([a], [pane({ session_id: 'NEW', uid: 't1' })], bindings);
    assert.equal(r.actions[0].type, 'expire');
    assert.equal(r.actions[0].instance_id, null);
    assert.deepEqual(r.matches, {});
  }
  assert.equal(run([a], [], { 'id-cio': { instance_id: 'gone' } }).actions[0].instance_id, null);
});

test('expiry binding without a native session needs the established terminal identity, even for an idle shell', () => {
  const a = agent({ expires_at: expires });
  const binding = { 'id-cio': { instance_id: 'w1:p1', uid: 't1' } };
  for (const kind of ['claude', null]) {
    const r = run([a], [pane({ kind, session_id: null, uid: 't1' })], binding);
    assert.equal(r.actions[0].instance_id, 'w1:p1');
    const replacement = run([a], [pane({ kind, session_id: null, uid: 'other' })], binding);
    assert.equal(replacement.actions[0].instance_id, null);
  }
  assert.match(run([a], [pane({ session_id: null })], { 'id-cio': { instance_id: 'w1:p1' } }).actions[0].error, /identity/);
});

test('expiry finds a unique native session after restart without taking its workspace or sibling panes', () => {
  const r = run([agent({ expires_at: expires, session_id: 'S1' })], [
    pane({ id: 'w9:p2', workspace_id: 'w9', cwd: '/moved', status: 'working' }),
    pane({ id: 'w9:p3', workspace_id: 'w9', session_id: 'OTHER' }),
  ]);
  assert.deepEqual(types(r), ['expire']);
  assert.equal(r.actions[0].instance_id, 'w9:p2');
});

test('expiry preserves native-session conflicts even with a binding, and never takes another desired agent binding', () => {
  const a = agent({ expires_at: expires, session_id: 'S1' });
  const duplicate = run([a], [pane(), pane({ id: 'w2:p1' })], { 'id-cio': { instance_id: 'w1:p1' } });
  assert.equal(duplicate.conflicts.length, 1);
  assert.deepEqual(duplicate.actions, []);
  const shared = run([a, agent({ id: 'other', session_id: 'OTHER' })], [pane()],
    { other: { instance_id: 'w1:p1' } });
  assert.equal(shared.conflicts[0].id, a.id);
  assert.ok(!shared.actions.some((a) => a.type === 'expire'));
});

test('expiry does not treat a different sessionless agent in the same terminal as the expired worker', () => {
  const r = run([agent({ expires_at: expires })],
    [pane({ uid: 't1', name: 'replacement', session_id: null })],
    { 'id-cio': { instance_id: 'w1:p1', uid: 't1' } });
  assert.equal(r.actions[0].instance_id, null);
  assert.deepEqual(r.matches, {});
});

const when = (offset) => new Date(NOW + offset).toISOString();
const idleOmp = agent({ kind: 'omp', launch: ['omp'], session_id: 'S1', revision: 1, last_active_at: when(-3_600_000) });
const ompPane = pane({ kind: 'omp', focused: false, uid: 't7' });
const boundOmp = { [idleOmp.id]: { instance_id: ompPane.id, uid: 't7' } };

test('sleep requests only after the effective threshold; idle and done both qualify', () => {
  const request = { type: 'request_sleep', id: idleOmp.id, instance_id: ompPane.id, uid: 't7', sleep_after: '1h', revision: 1 };
  for (const status of ['idle', 'done']) {
    assert.deepEqual(run([idleOmp], [{ ...ompPane, status }], boundOmp, { sleepAfter: '1h' }).actions, [request]);
  }
  assert.deepEqual(run([idleOmp], [ompPane], boundOmp, { sleepAfter: '1h', now: NOW - 1 }).actions, []);
  assert.deepEqual(run([{ ...idleOmp, last_active_at: null, created_at: idleOmp.last_active_at }], [ompPane], boundOmp, { sleepAfter: '1h' }).actions, [request]);
  assert.deepEqual(run([{ ...idleOmp, sleep_after: '1h' }], [ompPane], boundOmp, { sleepAfter: '3d' }).actions, [request]);
});

test('sleepDelay precedence: global off > agent override > space override > global default', () => {
  const { parseSleepAfter, sleepDelay } = require('./sleep');
  assert.equal(sleepDelay(null, '10m', '1h'), null);
  assert.equal(sleepDelay(null, null, '1h'), null);
  assert.equal(sleepDelay('24h', 'never', '1h'), null);
  assert.equal(sleepDelay('24h', '30m', '4h'), '30m');
  assert.equal(sleepDelay('24h', '30m', 'never'), '30m');
  assert.equal(sleepDelay('24h', null, 'never'), null);
  assert.equal(sleepDelay('24h', null, '4h'), '4h');
  assert.equal(sleepDelay('24h', null, null), '24h');
  // parseSleepAfter rejects zero, negative, non-finite, overflowing, whitespace and non-string values
  for (const bad of [null, undefined, 0, -1, 60, NaN, Infinity, -Infinity, '', '0s', '0m', '-5m', '01h', '1.5h',
    '1w', '1h\n', ' 1h', '1h ', 'off', 'never', '999999999999999d', '104249991375d']) {
    assert.equal(parseSleepAfter(bad), null, String(bad));
    assert.equal(sleepDelay(bad, '10m', '1h'), null, `invalid global ${String(bad)}`);
  }
  assert.equal(parseSleepAfter('1s'), 1000);
  assert.equal(parseSleepAfter('2m'), 120_000);
  assert.equal(parseSleepAfter('3h'), 10_800_000);
  assert.equal(parseSleepAfter('1d'), 86_400_000);
});

test('sleep vetoes work, blocked, exited, unknown, focus, unverified panes, disabled, expiry and off/never', () => {
  const check = (label, editAgent = {}, editPane = {}, binding = boundOmp, sleepAfter = '1h') => {
    const plan = run([{ ...idleOmp, ...editAgent }], [{ ...ompPane, ...editPane }], binding, { sleepAfter });
    assert.equal(plan.actions.some((a) => a.type === 'request_sleep'), false, label);
  };
  for (const status of ['working', 'blocked', 'exited', 'unknown']) check(status, {}, { status });
  check('focused', {}, { focused: true });
  check('focus unknown', {}, { focused: null });
  check('missing terminal id', {}, { uid: null });
  check('changed terminal id', {}, { uid: 'other' });
  check('changed session', {}, { session_id: 'another' });
  check('resume is disabled', { resume: false });
  check('no recorded session', { session_id: null }, { session_id: null });
  check('Buzz is configured', { channels: [{ type: 'buzz' }] });
  check('session activity more recent than status', {}, { session_mtime: when(-1000) });
  check('not yet bound', {}, {}, {});
  check('other kind', { kind: 'claude' }, { kind: 'claude' });
  check('disabled', { enabled: false });
  check('expired', { expires_at: when(0) });
  check('recently woke', { last_wake_at: when(-1000) });
  check('no activity or creation time', { last_active_at: null, created_at: null });
  check('longer override', { sleep_after: '90m' });
  check('never', { sleep_after: 'never' });
  check('off even with override', { sleep_after: '1s' }, {}, boundOmp, null);
});

test('duplicate native session remains a conflict even when one candidate is bound', () => {
  const observed = [ompPane, { ...ompPane, id: 'w2:p1', uid: 't8' }];
  const r = run([idleOmp], observed, boundOmp, { sleepAfter: '1h' });
  assert.deepEqual(r.conflicts, [{ id: idleOmp.id, instance_ids: observed.map((p) => p.id) }]);
  assert.deepEqual(r.actions, []);
});

test('sleep lifecycle restores screens, keeps bindings, wakes in the same pane and expires it', () => {
  const asleep = { ...idleOmp, asleep_at: when(0), sleep_uid: 't7' };
  const screen = { ...ompPane, name: null, kind: null, session_id: null, status: 'asleep',
    asleep: { agent_id: asleep.id, asleep_at: asleep.asleep_at } };
  assert.deepEqual(run([asleep], [screen], boundOmp).actions, []);
  assert.deepEqual(run([asleep], [{ ...screen, asleep: undefined, unverified: true }], boundOmp).actions, []);
  for (const observed of [[], [ompPane], [{ ...screen, asleep: undefined }]]) {
    const r = run([asleep], observed, boundOmp);
    assert.deepEqual(types(r), observed.length ? ['sleep'] : ['unbind', 'sleep']);
    assert.equal(r.actions.at(-1).instance_id, observed.length ? ompPane.id : null);
  }
  const awake = run([idleOmp], [screen], boundOmp).actions;
  assert.equal(awake[0].type, 'wake');
  assert.deepEqual(awake[0].argv, ['omp', '--resume=S1']);
  assert.equal(awake[0].instance_id, ompPane.id);
  assert.deepEqual(types(run([{ ...asleep, enabled: false }], [], boundOmp)), ['unbind']);
  const expired = run([{ ...asleep, expires_at: when(0) }], [screen], boundOmp).actions;
  assert.equal(expired[0].type, 'expire');
  assert.equal(expired[0].instance_id, ompPane.id);
});

// Host traits (a host adapter's traits.can and traits.describes).
test('can: a host that cannot launch gets no launch and no hold; one that cannot rename or relabel is not asked to', () => {
  const missing = agent({ kind: 'opencode', launch: undefined, env: undefined }); // no profile, no resumable kind: never read
  assert.deepEqual(run([missing], [], {}, { can: [] }).actions, []);
  const bound = { 'id-cio': { instance_id: 'w1:p1' } };
  assert.deepEqual(run([agent({ session_id: 'S1' })], [pane({ status: 'exited' })], bound, { can: ['rename', 'relabel'] }).actions, []);
  const other = [pane({ name: 'wrong', workspace_label: 'old' })];
  assert.deepEqual(types(run([agent({ session_id: 'S1' })], other, bound)), ['rename', 'relabel']);
  assert.deepEqual(types(run([agent({ session_id: 'S1' })], other, bound, { can: ['launch', 'relabel'] })), ['relabel']);
  assert.deepEqual(types(run([agent({ session_id: 'S1' })], other, bound, { can: ['launch', 'rename'] })), ['rename']);
  assert.deepEqual(run([agent({ session_id: 'S1' })], other, bound, { can: [] }).actions, []);
});

test('can: without sleep nothing is asked to sleep or wake, and a sleeping agent keeps its instance', () => {
  assert.deepEqual(run([idleOmp], [ompPane], boundOmp, { sleepAfter: '1h', can: ['launch', 'rename', 'relabel', 'close'] }).actions, []);
  const asleep = { ...idleOmp, asleep_at: when(0), sleep_uid: 't7' };
  const r = run([asleep], [ompPane], boundOmp, { can: ['launch'] });
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.matches, { [asleep.id]: ompPane.id });
});

test('can: an expiry is planned without close too (the agent is retired, nothing is closed)', () => {
  const r = run([agent({ expires_at: expires, session_id: 'S1' })], [pane()], { 'id-cio': { instance_id: 'w1:p1' } }, { can: [] });
  assert.deepEqual(types(r), ['expire']);
  assert.equal(r.actions[0].instance_id, 'w1:p1');
});

test('describes host: an agent is its instance, whatever kind and folder it shows now', () => {
  const host = { describes: 'host', can: [] };
  const thread = pane({ id: 'T1', session_id: 'T1', kind: 'codex', cwd: '/moved', name: 'Fix the flaky test' });
  const a = agent({ session_id: 'T1' }); // claude in /a/cio as last described
  const bound = run([a], [thread], { 'id-cio': { instance_id: 'T1' } }, host);
  assert.deepEqual([bound.matches, bound.actions, bound.conflicts], [{ 'id-cio': 'T1' }, [], []]);
  const bySession = run([a], [thread], {}, host);
  assert.deepEqual(bySession.matches, { 'id-cio': 'T1' });
  assert.deepEqual(bySession.actions, [{ type: 'bind', id: 'id-cio', instance_id: 'T1' }]);
  // the same facts on a host rostr describes: the binding is dropped, and kind keeps the session from matching
  assert.deepEqual(run([a], [thread], { 'id-cio': { instance_id: 'T1' } }, { can: [] }).matches, {});
});

test('describes host: a folder identifies nothing, so threads that share one are neither claimed nor a conflict', () => {
  const host = { describes: 'host', can: [] };
  const threads = [pane({ id: 'T2', session_id: 'T2' }), pane({ id: 'T3', session_id: 'T3' })];
  const r = run([agent({ session_id: 'T1' })], threads, { 'id-cio': { instance_id: 'T1' } }, host);
  assert.deepEqual([r.matches, r.conflicts, r.actions], [{}, [], [{ type: 'unbind', id: 'id-cio' }]]);
  assert.deepEqual(r.untracked.map((u) => u.instance_id), ['T2', 'T3']);
  const one = run([agent()], [pane({ id: 'T2', session_id: 'T2' })], {}, host);
  assert.deepEqual([one.matches, one.conflicts], [{}, []]);
  // on a host rostr describes, one such instance is the agent's and two are a conflict
  assert.deepEqual(run([agent()], [pane({ id: 'T2', session_id: 'T2' })], {}).matches, { 'id-cio': 'T2' });
  assert.equal(run([agent()], threads, {}).conflicts.length, 1);
});
