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
  pane_id: 'w1:p1', workspace_id: 'w1', workspace_label: 'cio', cwd: '/a/cio',
  kind: 'claude', agent_name: 'cio', agent_status: 'idle', session_id: 'S1', ...o,
});
const run = (d, o, b = {}, opts = {}) => reconcile(d, o, b, { now: NOW, backoff: {}, ...opts });
const types = (r) => r.actions.map((a) => a.type);

test('rule 1: valid binding matches, nothing to do', () => {
  const r = run([agent({ session_id: 'S1' })], [pane()], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.matches, { 'id-cio': 'w1:p1' });
});

test('rule 1: valid binding to an unnamed pane → rename only', () => {
  const r = run([agent({ session_id: 'S1' })], [pane({ pane_id: 'w9:p1', workspace_id: 'w9', agent_name: null, session_id: 'S1' })], { 'id-cio': { pane_id: 'w9:p1' } });
  assert.deepEqual(types(r), ['rename']);
});

test('rule 1: binding to a pane whose cwd changed is dropped', () => {
  const r = run([agent()], [pane({ cwd: '/other', agent_name: 'cio' })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['unbind', 'launch']);
  assert.deepEqual(r.actions[0], { type: 'unbind', id: 'id-cio' });
});

test('rule 1: binding whose pane is gone is unbound and agent relaunched', () => {
  const r = run([agent()], [], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['unbind', 'launch']);
});

test('held: no launch until the hold ends (also when the pane closed meanwhile), then launch', () => {
  const held = (until) => ({ backoff: { 'id-cio': { until, fails: 0, held: true } } });
  assert.deepEqual(run([agent()], [], {}, held(NOW + 1)).actions, []);
  assert.deepEqual(types(run([agent()], [], {}, held(NOW))), ['launch']);
  const exited = [pane({ agent_status: 'exited' })], bound = { 'id-cio': { pane_id: 'w1:p1' } };
  assert.ok(!types(run([agent({ session_id: 'S1' })], exited, bound, held(NOW + 1))).includes('launch'));
  assert.ok(types(run([agent({ session_id: 'S1' })], exited, bound, held(NOW))).includes('launch'));
});

test('held agent seen running again (restarted by hand) → release the hold', () => {
  const r = run([agent({ session_id: 'S1' })], [pane()], {}, { backoff: { 'id-cio': { until: NOW + 1, fails: 0, held: true } } });
  assert.deepEqual(r.actions, [{ type: 'bind', id: 'id-cio', pane_id: 'w1:p1' }, { type: 'release', id: 'id-cio' }]);
});

test('rule 1: binding is keyed by id, so a changed herdr name keeps the pane and renames it', () => {
  const r = run([agent({ name: 'chief', session_id: 'S1' })], [pane({ agent_name: 'cio' })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(r.matches, { 'id-cio': 'w1:p1' });
  assert.deepEqual(r.actions, [{ type: 'rename', id: 'id-cio', pane_id: 'w1:p1', name: 'chief' }]);
});

test('rule 2: session_id match beats cwd, produces bind', () => {
  const r = run([agent({ session_id: 'S1' })], [
    pane({ pane_id: 'w1:p1', cwd: '/elsewhere', agent_name: null, session_id: 'S1' }),
    pane({ pane_id: 'w1:p2', agent_name: null, session_id: 'S2' }),
  ]);
  assert.equal(r.matches['id-cio'], 'w1:p1');
  assert.ok(r.actions.some((a) => a.type === 'bind' && a.id === 'id-cio' && a.pane_id === 'w1:p1'));
});

test('rule 3: exactly one pane with same kind+cwd and no other claimant', () => {
  const r = run([agent()], [pane({ agent_name: null, session_id: 'X' })]);
  assert.equal(r.matches['id-cio'], 'w1:p1');
  assert.deepEqual(types(r).sort(), ['bind', 'record_session', 'rename']);
});

test('rule 3: two candidate panes is a conflict, no actions on either', () => {
  const r = run([agent()], [
    pane({ pane_id: 'w1:p1', agent_name: null }),
    pane({ pane_id: 'w1:p2', agent_name: null }),
  ]);
  assert.deepEqual(r.conflicts, [{ id: 'id-cio', pane_ids: ['w1:p1', 'w1:p2'] }]);
  assert.deepEqual(r.actions, []);
  assert.equal(r.matches['id-cio'], undefined);
});

test('rule 3: two desired agents claiming the same cwd → both conflicted, no actions', () => {
  const r = run([agent({ id: 'id-a', name: 'a' }), agent({ id: 'id-b', name: 'b' })], [pane({ agent_name: null })]);
  assert.deepEqual(r.matches, {});
  assert.deepEqual(r.conflicts.map((c) => c.id).sort(), ['id-a', 'id-b']);
  assert.deepEqual(r.actions, []);
});

test('matched, herdr name differs → rename to the herdr name', () => {
  const r = run([agent({ session_id: 'S1' })], [pane({ agent_name: 'wrong' })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'rename', id: 'id-cio', pane_id: 'w1:p1', name: 'cio' }]);
});

test('matched, workspace label differs → relabel', () => {
  const r = run([agent({ session_id: 'S1' })], [pane({ workspace_label: 'old' })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'relabel', id: 'id-cio', workspace_id: 'w1', label: 'cio' }]);
});

test('two agents in one workspace: a label they agree on is applied; labels that differ leave the workspace as it is', () => {
  const a = agent({ session_id: 'S1', workspace_label: 'app' });
  const b = agent({ id: 'id-b', name: 'b', cwd: '/a/b', session_id: 'S2', workspace_label: 'tools' });
  const bound = { 'id-cio': { pane_id: 'w1:p1' }, 'id-b': { pane_id: 'w1:p2' } };
  const panes = (label) => [pane({ workspace_label: label }), pane({ pane_id: 'w1:p2', cwd: '/a/b', agent_name: 'b', session_id: 'S2', workspace_label: label })];
  // each would rename the workspace back on its turn, whichever label it has now
  for (const label of ['app', 'tools', 'other']) assert.deepEqual(run([a, b], panes(label), bound).actions, [], label);
  assert.deepEqual(types(run([a, { ...b, workspace_label: 'app' }], panes('other'), bound)), ['relabel', 'relabel']);
  // an agent in another workspace has no say
  const far = [pane({ workspace_label: 'old' }), pane({ pane_id: 'w2:p1', workspace_id: 'w2', cwd: '/a/b', agent_name: 'b', session_id: 'S2', workspace_label: 'tools' })];
  assert.deepEqual(run([a, b], far, { ...bound, 'id-b': { pane_id: 'w2:p1' } }).actions, [{ type: 'relabel', id: 'id-cio', workspace_id: 'w1', label: 'app' }]);
});

test('matched, session_id differs → record_session', () => {
  const r = run([agent({ session_id: 'OLD' })], [pane({ session_id: 'NEW' })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'record_session', id: 'id-cio', session_id: 'NEW' }]);
});

test('matched, stored session null, pane has one → record_session', () => {
  const r = run([agent({ session_id: null })], [pane()], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(r.actions, [{ type: 'record_session', id: 'id-cio', session_id: 'S1' }]);
});

test('rule 2: two panes with same session_id → conflict', () => {
  const r = run([agent({ session_id: 'S1' })], [
    pane({ pane_id: 'w1:p1', agent_name: null, session_id: 'S1' }),
    pane({ pane_id: 'w1:p2', agent_name: null, session_id: 'S1' }),
  ]);
  assert.deepEqual(r.conflicts, [{ id: 'id-cio', pane_ids: ['w1:p1', 'w1:p2'] }]);
  assert.deepEqual(r.actions, []);
  assert.equal(r.matches['id-cio'], undefined);
});

test('rule 2 conflict not rescued by rule 3', () => {
  const r = run([agent({ session_id: 'S1' })], [
    pane({ pane_id: 'w1:p1', agent_name: null, session_id: 'S1' }),
    pane({ pane_id: 'w1:p2', agent_name: null, session_id: 'S1' }),
    pane({ pane_id: 'w1:p3', agent_name: null, session_id: 'X', cwd: '/a/cio' }),
  ]);
  assert.deepEqual(r.conflicts, [{ id: 'id-cio', pane_ids: ['w1:p1', 'w1:p2'] }]);
  assert.equal(r.matches['id-cio'], undefined);
  assert.ok(r.untracked.some((u) => u.pane_id === 'w1:p3'));
});

test('matched, status exited, enabled → hold first; after the hold, launch with resume args', () => {
  const exited = [pane({ agent_status: 'exited' })], bound = { 'id-cio': { pane_id: 'w1:p1' } };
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
  const r = run([agent({ enabled: false })], [pane({ agent_status: 'exited' })], { 'id-cio': { pane_id: 'w1:p1' } });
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
  const r = run([agent({ enabled: false, session_id: 'S1' })], [pane({ agent_name: null })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.deepEqual(types(r), ['rename']);
});

test('observed agents matched to nothing are untracked; shell panes are not', () => {
  const r = run([], [pane({ agent_name: 'stray' }), pane({ pane_id: 'w1:p2', kind: null, agent_name: null, agent_status: null })]);
  assert.deepEqual(r.untracked, [{ pane_id: 'w1:p1', kind: 'claude', agent_name: 'stray', cwd: '/a/cio' }]);
});

test('a pane bound to one agent is not a rule-3 candidate for another', () => {
  const r = run([agent({ id: 'id-a', name: 'a' }), agent({ id: 'id-b', name: 'b', cwd: '/a/cio' })],
    [pane({ agent_name: 'a' })], { 'id-a': { pane_id: 'w1:p1' } });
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
      [pane({ agent_status: 'working' })], { 'id-cio': { pane_id: 'w1:p1' } });
    assert.deepEqual(types(r), ['expire']);
    assert.equal(r.actions[0].pane_id, 'w1:p1');
    assert.equal(r.actions[0].expires_at, expires);
  }
});

test('expiry never claims by cwd alone or a replacement native identity', () => {
  const a = agent({ expires_at: expires, session_id: 'OLD' });
  for (const bindings of [{}, { 'id-cio': { pane_id: 'w1:p1', terminal_id: 't1' } }]) {
    const r = run([a], [pane({ session_id: 'NEW', terminal_id: 't1' })], bindings);
    assert.equal(r.actions[0].type, 'expire');
    assert.equal(r.actions[0].pane_id, null);
    assert.deepEqual(r.matches, {});
  }
  assert.equal(run([a], [], { 'id-cio': { pane_id: 'gone' } }).actions[0].pane_id, null);
});

test('expiry binding without a native session needs the established terminal identity, even for an idle shell', () => {
  const a = agent({ expires_at: expires });
  const binding = { 'id-cio': { pane_id: 'w1:p1', terminal_id: 't1' } };
  for (const kind of ['claude', null]) {
    const r = run([a], [pane({ kind, session_id: null, terminal_id: 't1' })], binding);
    assert.equal(r.actions[0].pane_id, 'w1:p1');
    const replacement = run([a], [pane({ kind, session_id: null, terminal_id: 'other' })], binding);
    assert.equal(replacement.actions[0].pane_id, null);
  }
  assert.match(run([a], [pane({ session_id: null })], { 'id-cio': { pane_id: 'w1:p1' } }).actions[0].error, /identity/);
});

test('expiry finds a unique native session after restart without taking its workspace or sibling panes', () => {
  const r = run([agent({ expires_at: expires, session_id: 'S1' })], [
    pane({ pane_id: 'w9:p2', workspace_id: 'w9', cwd: '/moved', agent_status: 'working' }),
    pane({ pane_id: 'w9:p3', workspace_id: 'w9', session_id: 'OTHER' }),
  ]);
  assert.deepEqual(types(r), ['expire']);
  assert.equal(r.actions[0].pane_id, 'w9:p2');
});

test('expiry preserves native-session conflicts even with a binding, and never takes another desired agent binding', () => {
  const a = agent({ expires_at: expires, session_id: 'S1' });
  const duplicate = run([a], [pane(), pane({ pane_id: 'w2:p1' })], { 'id-cio': { pane_id: 'w1:p1' } });
  assert.equal(duplicate.conflicts.length, 1);
  assert.deepEqual(duplicate.actions, []);
  const shared = run([a, agent({ id: 'other', session_id: 'OTHER' })], [pane()],
    { other: { pane_id: 'w1:p1' } });
  assert.equal(shared.conflicts[0].id, a.id);
  assert.ok(!shared.actions.some((a) => a.type === 'expire'));
});

test('expiry does not treat a different sessionless agent in the same terminal as the expired worker', () => {
  const r = run([agent({ expires_at: expires })],
    [pane({ terminal_id: 't1', agent_name: 'replacement', session_id: null })],
    { 'id-cio': { pane_id: 'w1:p1', terminal_id: 't1' } });
  assert.equal(r.actions[0].pane_id, null);
  assert.deepEqual(r.matches, {});
});

const when = (offset) => new Date(NOW + offset).toISOString();
const idleOmp = agent({ kind: 'omp', launch: ['omp'], session_id: 'S1', revision: 1, last_active_at: when(-3_600_000) });
const ompPane = pane({ kind: 'omp', focused: false, terminal_id: 't7' });
const boundOmp = { [idleOmp.id]: { pane_id: ompPane.pane_id, terminal_id: 't7' } };

test('sleep requests only after the effective threshold; idle and done both qualify', () => {
  const request = { type: 'request_sleep', id: idleOmp.id, pane_id: ompPane.pane_id, terminal_id: 't7', sleep_after: '1h', revision: 1 };
  for (const agent_status of ['idle', 'done']) {
    assert.deepEqual(run([idleOmp], [{ ...ompPane, agent_status }], boundOmp, { sleepAfter: '1h' }).actions, [request]);
  }
  assert.deepEqual(run([idleOmp], [ompPane], boundOmp, { sleepAfter: '1h', now: NOW - 1 }).actions, []);
  assert.deepEqual(run([{ ...idleOmp, last_active_at: null, created_at: idleOmp.last_active_at }], [ompPane], boundOmp, { sleepAfter: '1h' }).actions, [request]);
  assert.deepEqual(run([{ ...idleOmp, sleep_after: '1h' }], [ompPane], boundOmp, { sleepAfter: '3d' }).actions, [request]);
});

test('sleep vetoes work, blocked, exited, unknown, focus, unverified panes, disabled, expiry and off/never', () => {
  const check = (label, editAgent = {}, editPane = {}, binding = boundOmp, sleepAfter = '1h') => {
    const plan = run([{ ...idleOmp, ...editAgent }], [{ ...ompPane, ...editPane }], binding, { sleepAfter });
    assert.equal(plan.actions.some((a) => a.type === 'request_sleep'), false, label);
  };
  for (const agent_status of ['working', 'blocked', 'exited', 'unknown']) check(agent_status, {}, { agent_status });
  check('focused', {}, { focused: true });
  check('focus unknown', {}, { focused: null });
  check('missing terminal id', {}, { terminal_id: null });
  check('changed terminal id', {}, { terminal_id: 'other' });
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
  const observed = [ompPane, { ...ompPane, pane_id: 'w2:p1', terminal_id: 't8' }];
  const r = run([idleOmp], observed, boundOmp, { sleepAfter: '1h' });
  assert.deepEqual(r.conflicts, [{ id: idleOmp.id, pane_ids: observed.map((p) => p.pane_id) }]);
  assert.deepEqual(r.actions, []);
});

test('sleep lifecycle restores screens, keeps bindings, wakes in the same pane and expires it', () => {
  const asleep = { ...idleOmp, asleep_at: when(0), sleep_terminal_id: 't7' };
  const screen = { ...ompPane, agent_name: null, kind: null, session_id: null, agent_status: 'asleep',
    sleep_screen: { agent_id: asleep.id, asleep_at: asleep.asleep_at } };
  assert.deepEqual(run([asleep], [screen], boundOmp).actions, []);
  assert.deepEqual(run([asleep], [{ ...screen, sleep_screen: undefined, sleep_probe_failed: true }], boundOmp).actions, []);
  for (const observed of [[], [ompPane], [{ ...screen, sleep_screen: undefined }]]) {
    const r = run([asleep], observed, boundOmp);
    assert.deepEqual(types(r), observed.length ? ['sleep_screen'] : ['unbind', 'sleep_screen']);
    assert.equal(r.actions.at(-1).pane_id, observed.length ? ompPane.pane_id : null);
  }
  const awake = run([idleOmp], [screen], boundOmp).actions;
  assert.equal(awake[0].type, 'wake_screen');
  assert.deepEqual(awake[0].argv, ['omp', '--resume=S1']);
  assert.equal(awake[0].pane_id, ompPane.pane_id);
  assert.deepEqual(types(run([{ ...asleep, enabled: false }], [], boundOmp)), ['unbind']);
  const expired = run([{ ...asleep, expires_at: when(0) }], [screen], boundOmp).actions;
  assert.equal(expired[0].type, 'expire');
  assert.equal(expired[0].pane_id, ompPane.pane_id);
});
