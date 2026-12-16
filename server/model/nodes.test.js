const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, T0 } = require('../fixture');
const { healthRules } = require('./nodes');

const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
const errOf = (fn) => { try { fn(); } catch (e) { return e; } return null; };

function world() {
  const w = setup();
  const alice = w.alice();
  w.office = w.model.createNode(alice, { name: 'workstation', ssh_target: 'alice@workstation' });
  w.laptop = w.model.createNode(alice, { name: 'laptop' });
  w.cio = w.model.createAgent(alice, { space: 'work', name: 'CIO', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/a/cio' }).agent;
  w.hello = (nodeId = w.office.id, o = {}) => w.model.nodeConnected(nodeId, { versions: { node: '0.2.0' }, channel_types: ['herdr-pane'], profiles: ['omp'], accepted_spaces: ['work'], ...o });
  w.inst = (o = {}) => ({ id: 'w1:p1', uid: 't1',
    workspace_label: 'cio', cwd: '/a/cio', kind: 'omp', name: 'cio', status: 'working', session_id: null, agent_id: w.cio.id, ...o });
  // An observed herdr-pane channel as the node reports it: config plus the display its plug-in built.
  w.chan = (pane = 'w1:p1', agentId = w.cio.id) => ({ agent_id: agentId, type: 'herdr-pane', source: 'observed',
    config: { herdr_session: 'default', socket_path: '/s', pane_id: pane, herdr_name: 'cio' },
    display: { text: `pane ${pane} on workstation`, commands: { prompt: ['herdr', 'agent', 'prompt', 'cio', '<text>'], remote_prefix: ['ssh', 'alice@workstation'] } } });
  // A configured channel's state as the node reports it.
  w.att = (channelId, state, detail = {}) => ({ channel_id: channelId, source: 'configured', state, detail });
  w.buzz = (ref = 'CIO', o = {}) => w.model.addChannel(w.alice(), ref, { type: 'buzz', config: { identity: 'CIO', npub: 'npub1abc' }, ...o }).channel;
  w.report = (o = {}) => w.model.applyReport(w.office.id, { instances: [w.inst()], conflicts: [], channels: [w.chan()], sessions: [], results: [], ...o });
  w.types = () => w.db.prepare('SELECT type FROM events ORDER BY seq').all().map((e) => e.type);
  w.after = (seq) => w.db.prepare('SELECT type, data FROM events WHERE seq > ? ORDER BY seq').all(seq).map((e) => ({ type: e.type, data: JSON.parse(e.data) }));
  w.seq = () => w.db.prepare('SELECT MAX(seq) s FROM events').get().s;
  return w;
}

test('createNode: a person enrols a node; the one-time token authenticates as the node principal', () => {
  const w = world();
  assert.match(w.office.token, /^rostr_/);
  const who = w.as(w.office.token);
  assert.equal(who.principal.id, w.office.id);
  assert.equal(who.principal.type, 'node');
  assert.equal(w.model.nodeRow(w.office.id).owner_id, w.boot.principal_id);
  assert.ok(w.types().includes('node_enrolled'));
  const { principal, token } = w.model.createPrincipal(w.alice(), { type: 'service', name: 'svc' });
  assert.equal(codeOf(() => w.model.createNode(w.as(token.token), { name: 'x' })), 'forbidden');
  assert.ok(principal.id);
});

test('hello: connected, versions, accepted space slugs stored as ids; disconnect writes its event', () => {
  const w = world();
  w.hello();
  let n = w.model.getNode(w.alice(), w.office.id).node;
  assert.equal(n.connected, true);
  assert.equal(n.state, 'online');
  assert.deepEqual(n.accepted_spaces, ['work']);
  assert.deepEqual(JSON.parse(w.model.nodeRow(w.office.id).accepted_spaces), [w.space.work]);
  assert.deepEqual(n.versions, { node: '0.2.0' });
  assert.equal(n.may_sleep, false);
  w.hello(w.office.id, { may_sleep: true });                                 // every hello sets it again
  assert.equal(w.model.getNode(w.alice(), w.office.id).node.may_sleep, true);
  w.hello();
  assert.equal(w.model.listNodes(w.alice()).nodes.find((x) => x.id === w.office.id).may_sleep, false);
  w.model.nodeDisconnected(w.office.id);
  n = w.model.getNode(w.alice(), w.office.id).node;
  assert.equal(n.connected, false);
  assert.equal(n.state, 'stale');
  assert.deepEqual(w.types().slice(-2), ['node_connected', 'node_disconnected']);
});

test('status_since follows the displayed status, independent of reads, edits, reconnects and event retention', () => {
  const w = world();
  const at = (ms) => { w.clock.ms = T0 + ms; };
  const check = (status, ms) => {
    const agent = w.model.getAgent(w.alice(), w.cio.id).agent;
    assert.deepEqual([agent.status, agent.status_since], [status, new Date(T0 + ms).toISOString()]);
    assert.equal(w.model.listAgents(w.alice(), { status }).agents[0].status_since, agent.status_since);
  };
  check('node_offline', 0);
  at(100); w.hello();
  check('missing', 100);
  at(200); w.report();
  at(300); w.report();
  w.model.updateAgent(w.alice(), w.cio.id, { enabled: false, status_since: 'now', notes: 'review' });
  w.model.nodeDisconnected(w.office.id);
  at(400); w.hello();
  w.model.pruneEvents(0);
  check('working', 200);
  at(500); w.report({ instances: [] });
  check('disabled', 500);
  at(600); w.model.updateAgent(w.alice(), w.cio.id, { enabled: true });
  check('missing', 600);
  at(601000);
  check('node_offline', 600500);
  at(602000); w.report({ instances: [] });
  check('missing', 602000);
  at(603000); w.model.retireAgent(w.alice(), w.cio.id);
  check('retired', 603000);
});

test('current_session follows the binding, not old usage, a stale resume target or the wrong kind', () => {
  const w = world();
  w.hello();
  const agent = () => w.model.getAgent(w.alice(), w.cio.id).agent;
  const report = (fields, sessions = []) => w.report({ instances: [w.inst(fields)], sessions });
  report({ usage_session: 'folder' });
  assert.deepEqual([agent().current_session, agent().session_id, agent().inference], ['folder', null, null]);
  assert.equal(w.model.desiredFor(w.office.id).agents[0].session_id, null);
  report({ usage_session: 'other', session_id: 'fresh' }, [{ agent_id: w.cio.id, session_id: 'saved' }]);
  assert.deepEqual([agent().current_session, agent().session_id], ['fresh', 'saved']);
  report({});
  assert.equal(agent().current_session, 'saved');
  report({ kind: 'claude', session_id: 'wrong' });
  assert.equal(agent().current_session, null);
  report({ status: 'exited' });
  assert.equal(agent().current_session, null);
  w.report({ instances: [] });
  assert.equal(agent().current_session, null);
  report({ session_id: 'fresh' });
  assert.equal(w.model.retireAgent(w.alice(), w.cio.id).agent.current_session, null);
});

test('desiredFor: contract row shape, live agents of this node only, bindings, revision', () => {
  const w = world();
  const other = w.model.createAgent(w.alice(), { space: 'personal', name: 'rover', kind: 'pi', node: w.laptop.id, profile: 'pi', cwd: '/r' }).agent;
  let d = w.model.desiredFor(w.office.id);
  assert.deepEqual(d, {
    revision: w.cio.revision,
    sleep_after: null,
    agents: [{ id: w.cio.id, space_id: w.space.work, space_slug: 'work', name: 'CIO', kind: 'omp', profile: 'omp',
      cwd: '/a/cio', workspace_label: null, session_id: null, resume: true, relaunch_on_exit: true, enabled: true, tags: [], revision: w.cio.revision,
      expires_at: null, reports_to: null, channels: [], sleep_after: null, asleep_at: null, idle_since: null, sleep_reason: null,
      sleep_uid: null, last_wake_at: null, last_active_at: null, created_at: w.cio.created_at }],
    bindings: {},
  });
  w.hello();
  w.report();
  assert.deepEqual(w.model.desiredFor(w.office.id).bindings, { [w.cio.id]: { instance_id: 'w1:p1', uid: 't1' } });
  const retired = w.model.retireAgent(w.alice(), w.cio.id).agent;
  d = w.model.desiredFor(w.office.id);
  assert.deepEqual(d.agents, []);
  assert.deepEqual(d.bindings, {});
  assert.equal(d.revision, retired.revision);
  assert.ok(retired.revision > other.revision);
  assert.deepEqual(w.model.desiredFor(w.laptop.id).agents.map((a) => a.id), [other.id]);
});

function sleepWorld(patch = {}, global = '2s', session = 'S1') {
  const w = world();
  w.hello();
  w.model.setSleepSettings(w.alice(), { sleep_after: global });
  w.model.updateAgent(w.alice(), w.cio.id, { relaunch_on_exit: false, ...patch });
  w.agent = () => w.model.getAgent(w.alice(), w.cio.id).agent;
  if (session) w.report({ instances: [], channels: [], sessions: [{ agent_id: w.cio.id, session_id: session }] });
  w.cio = w.agent();
  w.idle = (o = {}) => w.inst({ status: 'idle', focused: false, session_id: session, ...o });
  w.bound = () => w.report({ instances: [w.idle()] });
  w.request = (o = {}) => ({ agent_id: w.cio.id, instance_id: 'w1:p1', uid: 't1', sleep_after: '2s', revision: w.cio.revision, ...o });
  w.trySleep = (o = {}, frame = {}, nodeId = w.office.id) => w.model.applyReport(nodeId, {
    revision: w.model.desiredFor(nodeId).revision, instances: [w.idle()], channels: [w.chan()], sleep_requests: [w.request(o)], ...frame,
  });
  w.sleep = () => { w.bound(); w.clock.ms = T0 + 2000; w.trySleep(); return w.agent().asleep_at; };
  return w;
}

test('sleep request: only a fresh, eligible, unfocused bound omp pane can sleep', async (t) => {
  for (const [reason, opts] of Object.entries({
    'globally off even with an override': { global: null, patch: { sleep_after: '2s' } },
    'agent opted out': { patch: { sleep_after: 'never' } },
    'disabled': { patch: { enabled: false } },
    'other kind': { patch: { kind: 'claude' }, instance: { kind: 'claude' } },
    'does not resume': { patch: { resume: false } },
    'no stored session': { session: null },
    'no reported session': { instance: { session_id: null } },
    'different reported session': { instance: { session_id: 'another' } },
    'configured Buzz, even when not attached': { buzz: true },
    'expired at this instant': { patch: { expires_at: new Date(T0 + 2000).toISOString() } },
    'effective duration changed': { patch: { sleep_after: '3s' }, seconds: 3 },
    'stale row revision': { request: { revision: 1 } },
    'stale frame revision': { frame: { revision: 1 } },
    'future frame revision': { frame: { revision: 100 } },
    'missing frame revision': { frame: { revision: undefined } },
    'too soon': { seconds: 1 },
    'not previously bound': { unbound: true },
    'wrong pane': { request: { instance_id: 'w1:p9' } },
    'wrong terminal': { request: { uid: 'different' } },
    'replaced terminal': { request: { uid: 'different' }, instance: { uid: 'different' } },
    'wrong reported kind': { instance: { kind: 'codex' } },
    'wrong reported cwd': { instance: { cwd: '/another' } },
    'working': { instance: { status: 'working' } },
    'blocked': { instance: { status: 'blocked' } },
    'exited': { instance: { status: 'exited' } },
    'unknown': { instance: { status: 'unknown' } },
    'focused': { instance: { focused: true } },
    'missing focus evidence': { instance: { focused: undefined } },
    'conflict': { conflict: true },
    'duplicate binding': { duplicate: 'agent' },
    'same pane also reported unbound': { duplicate: 'pane' },
    'duplicate native session': { duplicate: 'session' },
    'non-accepting node': { accepts: false },
    'different node': { foreign: true },
  })) {
    await t.test(reason, () => {
      const w = sleepWorld(opts.patch, opts.global, opts.session);
      if (opts.buzz) w.buzz('CIO', { config: {} });
      if (opts.accepts === false) w.hello(w.office.id, { accepted_spaces: ['personal'] });
      if (!opts.unbound) w.bound();
      w.clock.ms = T0 + 1000 * (opts.seconds ?? 2);
      const pane = w.idle({ session_id: 'S1', ...opts.instance });
      const instances = [pane];
      if (opts.duplicate === 'agent') instances.push(w.idle({ id: 'w2:p1', uid: 't2' }));
      if (opts.duplicate === 'pane') instances.push(w.idle({ agent_id: null }));
      if (opts.duplicate === 'session') instances.push(w.idle({ agent_id: null, id: 'w2:p1', uid: 't2', session_id: 'S1' }));
      const conflicts = opts.conflict ? [{ agent_id: w.cio.id, instance_ids: ['w1:p1', 'w2:p1'] }] : [];
      const node = opts.foreign ? w.laptop.id : w.office.id;
      if (opts.foreign) w.hello(node);
      w.trySleep(opts.request, { instances, conflicts, ...opts.frame }, node);
      assert.equal(w.agent().asleep_at, null);
      assert.equal(w.types().filter((type) => type === 'slept').length, 0);
    });
  }
});

test('a sleep request cannot nominate a session recorded in the same report', () => {
  const w = sleepWorld();
  w.bound();
  w.clock.ms = T0 + 2000;
  const session_id = 'replacement';
  w.trySleep({ revision: w.cio.revision + 1 }, {
    instances: [w.idle({ session_id })], sessions: [{ agent_id: w.cio.id, session_id }],
  });
  assert.equal(w.agent().session_id, session_id);
  assert.equal(w.agent().asleep_at, null);
});

test('sleep waits for the full delay after work ended, even when the REST activity event has expired', () => {
  const w = sleepWorld({ sleep_after: '2s' }, '30m');
  const stamp = (ms) => new Date(T0 + ms).toISOString();
  w.clock.ms = T0 + 3000;
  w.report(); // working
  w.clock.ms = T0 + 4000;
  w.trySleep();
  assert.equal(w.agent().asleep_at, null);
  assert.equal(w.agent().last_active_at, stamp(4000));
  w.clock.ms = T0 + 5999;
  w.model.pruneEvents(0);
  assert.equal(w.agent().last_active_at, null);
  assert.equal(w.model.desiredFor(w.office.id).agents[0].last_active_at, stamp(4000));
  w.trySleep();
  assert.equal(w.agent().asleep_at, null);
  w.clock.ms = T0 + 6000;
  w.trySleep();
  const a = w.agent();
  assert.deepEqual([a.status, a.asleep_at, a.idle_since, a.sleep_reason], ['idle', stamp(6000), stamp(4000), 'idle 2s']);
  assert.equal(Object.hasOwn(a, 'sleep_uid'), false);
  assert.equal(w.model.desiredFor(w.office.id).agents[0].sleep_uid, 't1');
  assert.equal(w.types().filter((type) => type === 'slept').length, 1);
});

test('awake contact keeps last-known named prompt commands when the sleep policy is off', () => {
  const w = world();
  const contact = () => w.model.contact(w.alice(), w.cio.id, 'herdr-pane');
  const commands = w.chan().display.commands;
  w.hello();
  w.report();
  assert.deepEqual(contact().channels[0].display.commands, commands);
  w.clock.ms += 91_000;
  w.model.touchNode(w.office.id);
  assert.deepEqual(contact().channels[0].display.commands, commands, 'online but the pane report is old');
  w.model.nodeDisconnected(w.office.id);
  assert.deepEqual(contact().channels[0].display.commands, commands, 'disconnected');
  w.clock.ms += 601_000;
  assert.equal(contact().status, 'node_offline');
  assert.deepEqual(contact().channels[0].display.commands, commands, 'offline');
  w.hello();
  assert.deepEqual(contact().channels[0].display.commands, commands, 'connected but not yet reverified');
});

test('a pending sleep shows the live status; only a fresh screen report publishes wake commands', () => {
  const w = sleepWorld();
  const contact = () => w.model.contact(w.alice(), w.cio.id, 'herdr-pane');
  const safe = { read: ['herdr', 'pane', 'read', 'w1:p1'], remote_prefix: ['ssh', 'alice@workstation'] };
  const commands = { ...safe, send_text: ['herdr', 'pane', 'send-text', 'w1:p1', '<text>'], submit: ['herdr', 'pane', 'send-keys', 'w1:p1', 'enter'] };
  const screen = { ...w.chan(), display: { text: 'sleep screen', commands } };
  const observedBuzz = { ...w.chan(), type: 'buzz' }; // observed channels are not the configured Buzz veto
  w.bound();
  w.clock.ms = T0 + 2000;
  w.trySleep({}, { channels: [screen, observedBuzz] });
  const asleep = w.agent().asleep_at;
  assert.ok(asleep);
  assert.equal(w.agent().status, 'idle');
  assert.equal(contact().status, 'idle');
  assert.deepEqual(contact().channels[0].display.commands, safe);
  assert.deepEqual(w.agent().channels.find((c) => c.type === 'herdr-pane').display.commands, safe);
  assert.deepEqual(w.model.listAgents(w.alice(), { status: 'asleep' }).agents, []);
  w.report({ instances: [], channels: [screen, observedBuzz] });
  assert.equal(contact().status, 'asleep');
  assert.deepEqual(contact().channels[0].display.commands, safe);
  w.bound();
  assert.equal(w.model.desiredFor(w.office.id).bindings[w.cio.id].uid, 't1');

  const showScreen = () => w.report({
    instances: [w.idle({ status: 'asleep', kind: null, session_id: null })],
    channels: [screen, observedBuzz],
    agent_changes: [{ op: 'retire', cause: 'program', reason: 'exited', agent_id: w.cio.id, instance_id: 'w1:p1' }],
  });
  showScreen();
  assert.equal(w.agent().status, 'asleep');
  assert.equal(contact().status, 'asleep');
  assert.deepEqual(contact().channels[0].display.commands, commands);
  assert.equal(w.model.metrics().agents.find((a) => a.agent_id === w.cio.id).up, false);
  assert.deepEqual(w.model.health(), { status: 'ok', issues: [] });

  w.clock.ms += 91_000;
  w.model.touchNode(w.office.id); // a live socket's acknowledgement is not proof that the screen still runs
  assert.deepEqual(contact().channels[0].display.commands, safe);
  showScreen();
  assert.deepEqual(contact().channels[0].display.commands, commands);
  w.model.nodeDisconnected(w.office.id);
  assert.deepEqual(contact().channels[0].display.commands, safe);
  w.hello(); // a new connection must re-verify even when the old address was recent
  assert.deepEqual(contact().channels[0].display.commands, safe);
  showScreen();
  assert.deepEqual(contact().channels[0].display.commands, commands);
  w.model.updateAgent(w.alice(), w.cio.id, { enabled: false });
  assert.deepEqual(contact().channels[0].display.commands, safe);
  w.model.updateAgent(w.alice(), w.cio.id, { enabled: true });

  w.model.nodeDisconnected(w.office.id);
  w.clock.ms += 601_000;
  assert.equal(w.agent().node_state, 'offline');
  assert.equal(w.agent().status, 'node_offline');
  assert.equal(w.agent().asleep_at, asleep);
  assert.equal(w.agent().retired_at, null);
  assert.equal(contact().status, 'node_offline');
  assert.deepEqual(contact().channels[0].display.commands, safe);
  assert.deepEqual(w.model.listAgents(w.alice(), { status: 'asleep' }).agents, []);
  assert.deepEqual(w.model.health(), { status: 'critical', issues: [
    { reason: 'node_offline', node: 'workstation', agent: 'CIO', agent_id: w.cio.id },
  ] });
});

test('live status changes and verified session mtime delay sleep without changing REST activity', () => {
  const w = sleepWorld();
  const stamp = (ms) => new Date(T0 + ms).toISOString();
  const activity = () => w.model.desiredFor(w.office.id).agents[0].last_active_at;
  w.bound();
  w.clock.ms = T0 + 3000;
  w.trySleep({}, { instances: [w.idle({ status: 'done' })] });
  assert.equal(w.agent().asleep_at, null, 'an idle → done transition is activity');
  assert.equal(activity(), stamp(3000));
  w.clock.ms = T0 + 4000;
  w.trySleep();
  assert.equal(w.agent().asleep_at, null, 'a done → idle transition is activity');
  assert.equal(activity(), stamp(4000));

  w.clock.ms = T0 + 7000;
  const newer = stamp(6500);
  for (const evidence of [
    { session_mtime: '2026-02-30T00:00:00.000Z' },
    { session_mtime: stamp(9000) },
    { session_mtime: stamp(3000) },
    { session_mtime: newer, session_id: null },
    { session_mtime: newer, session_id: 'other-session' },
    { session_mtime: newer, kind: 'codex' },
    { session_mtime: newer, cwd: '/another' },
  ]) {
    w.report({ instances: [w.idle(evidence)] });
    assert.equal(activity(), stamp(4000));
  }
  w.model.applyReport(w.laptop.id, { instances: [w.idle({ session_mtime: newer })] });
  assert.equal(activity(), stamp(4000));
  w.trySleep({}, { instances: [w.idle({ session_mtime: newer })] });
  assert.equal(w.agent().asleep_at, null, 'a short turn while disconnected is activity in the same report as the sleep request');
  assert.equal(activity(), newer);
  assert.equal(w.agent().last_active_at, null);

  w.clock.ms = T0 + 8500;
  w.trySleep({}, { instances: [w.idle({ session_mtime: newer })] });
  assert.equal(w.agent().idle_since, newer, 'a replayed mtime does not extend the idle period');
});

test('wake requests only match their own current sleep; a wake restarts the idle timer', () => {
  const w = sleepWorld();
  const asleep_at = w.sleep();
  const wake = { agent_id: w.cio.id, asleep_at, reason: 'input' };
  w.clock.ms += 3000;
  w.hello(w.laptop.id);
  w.model.applyReport(w.laptop.id, { wake_requests: [wake] });
  w.report({ instances: [w.idle({ status: 'asleep' })], wake_requests: [
    { ...wake, reason: 'operator' }, { ...wake, asleep_at: new Date(T0).toISOString() },
  ] });
  assert.equal(w.agent().asleep_at, asleep_at);
  assert.equal(w.agent().current_session, w.agent().session_id);
  w.clock.ms += 100;
  const seq = w.seq();
  w.report({ instances: [w.idle({ status: 'asleep' })], wake_requests: [wake, wake] });
  const awake = w.agent();
  assert.deepEqual([awake.status, awake.asleep_at, awake.idle_since, awake.sleep_reason, awake.last_wake_at],
    ['missing', null, null, null, new Date(T0 + 5100).toISOString()]);
  assert.equal(awake.status_since, awake.last_wake_at);
  assert.deepEqual(w.after(seq), [{ type: 'woke', data: { reason: 'input' } }]);
  w.bound();
  w.clock.ms = T0 + 7099;
  w.trySleep({ revision: awake.revision });
  assert.equal(w.agent().asleep_at, null);
  w.clock.ms = T0 + 7100;
  w.trySleep({ revision: awake.revision }, { wake_requests: [wake] });
  const sleptAgain = w.agent();
  assert.notEqual(sleptAgain.asleep_at, asleep_at);
  assert.equal(sleptAgain.idle_since, awake.last_wake_at);
  w.report({ instances: [w.idle({ status: 'asleep' })], wake_requests: [wake] });
  assert.equal(w.agent().asleep_at, sleptAgain.asleep_at);
});

test('hand-closing and expiry still retire sleepers', () => {
  for (const reason of ['closed', 'expired']) {
    const expires_at = new Date(T0 + 3000).toISOString();
    const w = sleepWorld(reason === 'expired' ? { expires_at } : {});
    assert.ok(w.sleep());
    w.clock.ms = T0 + 3000;
    w.report({ instances: [], ...(reason === 'expired'
      ? { results: [{ type: reason, seq: 1, agent_id: w.cio.id, detail: { expires_at, instance_id: 'w1:p1' } }] }
      : { agent_changes: [{ op: 'retire', cause: 'owner', reason, agent_id: w.cio.id, instance_id: 'w1:p1' }] }) });
    assert.equal(w.agent().status, 'retired');
    assert.deepEqual(w.model.desiredFor(w.office.id).agents, []);
    assert.equal(JSON.parse(w.db.prepare("SELECT data FROM events WHERE type = 'agent_retired'").get().data).reason, reason);
    assert.equal(w.model.agentRow(w.cio.id).retired_cause, reason === 'expired' ? 'deadline' : 'owner');
  }
});

test('desiredFor: each agent carries its configured channels (ord, then id); observed ones are never sent', () => {
  const w = world();
  w.hello();
  w.report();                                                           // an observed herdr-pane channel now exists
  const late = w.buzz('CIO', { ord: 2 });
  const early = w.model.addChannel(w.alice(), 'CIO', { type: 'slack', config: { channel: '#cio' } }).channel;
  assert.deepEqual(w.model.desiredFor(w.office.id).agents[0].channels, [
    { id: early.id, type: 'slack', config: { channel: '#cio' }, ord: 0 },
    { id: late.id, type: 'buzz', config: { identity: 'CIO', npub: 'npub1abc' }, ord: 2 },
  ]);
  w.model.removeChannel(w.alice(), 'CIO', early.id);
  assert.deepEqual(w.model.desiredFor(w.office.id).agents[0].channels.map((c) => c.id), [late.id]);
});

test('report: instances replaced wholesale; foreign agent ids dropped; status_changed per agent', () => {
  const w = world();
  w.hello();
  const stranger = w.model.createAgent(w.alice(), { space: 'personal', name: 'r', kind: 'pi', node: w.laptop.id, profile: 'pi', cwd: '/r' }).agent;
  w.report({ instances: [w.inst(), w.inst({ id: 'w2:p1', agent_id: stranger.id, kind: 'pi', name: null })] });
  const rows = w.db.prepare('SELECT id, agent_id FROM instances WHERE node_id = ? ORDER BY id').all(w.office.id);
  assert.deepEqual(rows, [{ id: 'w1:p1', agent_id: w.cio.id }, { id: 'w2:p1', agent_id: null }]);
  assert.equal(w.model.getAgent(w.alice(), w.cio.id).agent.status, 'working');
  const s = w.seq();
  w.report({ instances: [w.inst({ status: 'idle' })] });
  assert.deepEqual(w.db.prepare('SELECT id FROM instances WHERE node_id = ?').all(w.office.id), [{ id: 'w1:p1' }]);
  assert.deepEqual(w.after(s), [{ type: 'status_changed', data: { old: 'working', new: 'idle', instance_id: 'w1:p1' } }]);
  w.report({ instances: [], channels: [] });
  assert.equal(w.model.getAgent(w.alice(), w.cio.id).agent.status, 'missing');
});

test('report: untracked_seen once per new untracked pane', () => {
  const w = world();
  w.hello();
  const stray = w.inst({ id: 'w9:p1', agent_id: null, name: null, cwd: '/x', kind: 'claude' });
  w.report({ instances: [w.inst(), stray] });
  w.report({ instances: [w.inst(), stray] });
  assert.equal(w.types().filter((t) => t === 'untracked_seen').length, 1);
  assert.deepEqual(w.model.getNode(w.alice(), w.office.id).node.untracked,
    [{ instance_id: 'w9:p1', kind: 'claude', name: null, cwd: '/x', workspace_label: 'cio', profile: null, status: 'working' }]);
  // what the host says it runs the agent with, when it says (kept as rostr keeps names)
  w.report({ instances: [w.inst(), { ...stray, profile: ` ${'p'.repeat(70)} ` }] });
  assert.equal(w.model.getNode(w.alice(), w.office.id).node.untracked[0].profile, 'p'.repeat(64));
});

const inference = (extra = {}) => ({
  model: { id: 'raw/model-id', provider: 'custom', source: 'omp-selection', reported_at: '2026-10-06T12:00:00.000Z' },
  effort: { configured: 'auto', level: 'high', source: 'omp-thinking', reported_at: null },
  ...extra,
});

test('report inference: safe normalized observations are instance-only and visible to viewers', () => {
  const w = world();
  w.hello();
  const viewer = w.person('vic', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
  const value = inference();
  w.report({ instances: [w.inst({ session_id: 'S1', inference: {
    ...value, path: '/private', model: { ...value.model, prompt: 'private', filename: '/private' },
  } })], sessions: [{ agent_id: w.cio.id, session_id: 'S1' }] });
  assert.deepEqual(w.model.getAgent(viewer.caller(), 'CIO').agent.inference, value);
  assert.deepEqual(w.model.listAgents(viewer.caller()).agents[0].inference, value);
  assert.deepEqual(JSON.parse(w.db.prepare('SELECT inference FROM instances WHERE agent_id = ?').get(w.cio.id).inference), value);
  assert.equal('inference' in w.model.desiredFor(w.office.id).agents[0], false);
  assert.equal('inference' in w.model.agentRow(w.cio.id), false);
  const patched = w.model.updateAgent(w.alice(), 'CIO', { inference: null, notes: 'still read only' }).agent;
  assert.deepEqual(patched.inference, value);
  const created = w.model.createAgent(w.alice(), { space: 'work', name: 'other', kind: 'omp', node: w.office.id,
    profile: 'omp', cwd: '/other', inference: value }).agent;
  assert.equal(created.inference, null);
});

test('report inference: malformed metadata is dropped piecemeal without failing status or session reports', () => {
  const w = world();
  w.hello();
  w.report({ instances: [w.inst({ status: 'idle', session_id: 'S1', inference: {
    model: { provider: 'custom-provider', source: 'codex-session', reported_at: '2026-10-06T14:00:00+02:00' },
    effort: { configured: {}, level: '\\nprivate', source: '/private/session.jsonl' },
  } })], sessions: [{ agent_id: w.cio.id, session_id: 'S1' }] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.inference, {
    model: { id: null, provider: 'custom-provider', source: 'codex-session', reported_at: '2026-10-06T12:00:00.000Z' }, effort: null,
  });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.status, 'idle');
  assert.equal(w.model.agentRow(w.cio.id).session_id, 'S1');
  for (const value of [false, [], 'bad', { model: null, effort: {} }, null, undefined]) {
    w.report({ instances: [w.inst({ session_id: 'S1', inference: value })] });
    assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
    assert.equal(w.db.prepare('SELECT inference FROM instances WHERE agent_id = ?').get(w.cio.id).inference, null);
  }
});

test('report inference: bindings, kind and current session gate observations; nothing carries over', () => {
  const w = world();
  w.hello();
  const value = inference();
  const report = (extra = {}, sessions = []) => w.report({ instances: [w.inst({ session_id: 'S1', inference: value, ...extra })], sessions });
  report({}, [{ agent_id: w.cio.id, session_id: 'S1' }]);
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.inference, value);
  report({ id: 'w2:p1', session_id: 'S2', inference: undefined }, [{ agent_id: w.cio.id, session_id: 'S2' }]);
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
  report({ id: 'w2:p1', session_id: 'S2' });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.inference, value);
  report({ id: 'w2:p1', session_id: null });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
  report({ session_id: 'S2', kind: 'claude' });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
  report({ session_id: 'S1' });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
  report({ session_id: 'S2' });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.inference, value);
  w.model.updateAgent(w.alice(), 'CIO', { kind: 'claude' });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
  w.report({ instances: [], channels: [] });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
});

test('report inference: another node cannot overwrite an agent observation or publish an event for it', () => {
  const w = world();
  w.hello();
  w.report({ instances: [w.inst({ session_id: 'S1', inference: inference() })], sessions: [{ agent_id: w.cio.id, session_id: 'S1' }] });
  const seq = w.seq();
  w.model.applyReport(w.laptop.id, { instances: [w.inst({ session_id: 'S1', inference: inference({ effort: null }) })],
    sessions: [{ agent_id: w.cio.id, session_id: 'evil' }] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.inference, inference());
  assert.equal(w.model.agentRow(w.cio.id).session_id, 'S1');
  assert.equal(w.after(seq).some((e) => e.type === 'inference_changed'), false);
  w.model.updateAgent(w.alice(), 'CIO', { node: w.laptop.id });
  assert.equal(w.model.getAgent(w.alice(), 'CIO').agent.inference, null);
});

test('report inference: semantic transitions emit old/new while bound, timestamps and no-ops do not', () => {
  const w = world();
  w.hello();
  const report = (value, extra = {}) => w.report({ instances: [w.inst({ session_id: 'S1', inference: value, ...extra })],
    sessions: [{ agent_id: w.cio.id, session_id: 'S1' }] });
  let seq = w.seq();
  report(inference());
  assert.equal(w.after(seq).some((e) => e.type === 'inference_changed'), false);
  seq = w.seq();
  report(inference());
  const timed = inference({ model: { ...inference().model, reported_at: '2026-10-07T12:00:00.000Z' } });
  report(timed);
  assert.deepEqual(w.after(seq), []);
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.inference, timed);
  const changed = inference({ effort: { ...inference().effort, level: 'xhigh' } });
  report(changed);
  assert.deepEqual(w.after(seq), [{ type: 'inference_changed', data: { old: timed, new: changed, instance_id: 'w1:p1' } }]);
  seq = w.seq();
  report(null, { id: 'w2:p1' });
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'inference_changed'),
    [{ type: 'inference_changed', data: { old: changed, new: null, instance_id: 'w2:p1' } }]);
  seq = w.seq();
  report(inference(), { id: 'w2:p1' });
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'inference_changed'),
    [{ type: 'inference_changed', data: { old: null, new: inference(), instance_id: 'w2:p1' } }]);
  seq = w.seq();
  w.report({ instances: [], channels: [] });
  assert.equal(w.after(seq).some((e) => e.type === 'inference_changed'), false);
});

test('report links: the bound pane\'s links on every agent view, to viewers too; bad ones dropped; links_changed while bound', () => {
  const w = world();
  w.hello();
  const web = (pane) => `https://workstation.example.net:7317/?pane=${encodeURIComponent(pane)}`;
  const viewer = w.person('vic', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.links, {});                     // no bound pane yet
  w.report({ instances: [w.inst({ links: { web: web('w1:p1'), Bad: 'https://x', js: 'javascript:alert(1)', num: 3, long: `https://x/${'a'.repeat(2048)}` } }),
    w.inst({ id: 'w2:p1', agent_id: null, name: null, kind: 'claude', links: { web: web('w2:p1') } })] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.links, { web: web('w1:p1') });
  assert.deepEqual(w.model.listAgents(viewer.caller()).agents.map((a) => a.links), [{ web: web('w1:p1') }]);
  const other = w.model.adoptAgent(w.alice(), { node: w.office.id, instance_id: 'w2:p1', space: 'work', name: 'other', profile: 'omp' }).agent;
  assert.deepEqual(other.links, { web: web('w2:p1') });                                     // unbound panes carry links too
  let s = w.seq();
  w.report({ instances: [w.inst({ links: { web: web('w1:p1') } })] });
  assert.equal(w.after(s).filter((e) => e.type === 'links_changed').length, 0);
  w.report({ instances: [w.inst({ links: { web: web('w1:p1'), log: 'http://x/log' } })] });  // new templates, same pane
  assert.deepEqual(w.after(s).filter((e) => e.type === 'links_changed').map((e) => e.data),
    [{ old: { web: web('w1:p1') }, new: { web: web('w1:p1'), log: 'http://x/log' }, instance_id: 'w1:p1' }]);
  w.report({ instances: [w.inst({ links: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`l${i}`, 'https://x'])) })] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.links, {});                     // more than 8: none
  w.report({ instances: [], channels: [] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.links, {});
});

test('report tokens: the bound pane\'s on every agent view, to viewers too; bad ones dropped, never failing; tokens_changed only on change while bound', () => {
  const w = world();
  w.hello();
  const t = (name, text) => ({ source: 'herdr-workspace', name, text });
  const mr = t('mr_opened', '\u{F04C2} 3');
  const viewer = w.person('vic', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.tokens, []);                    // no bound pane yet
  let s = w.seq();
  w.report({ instances: [w.inst({ tokens: [t('zz', 'ok'), mr, t('Bad', 'x'), t('n', 3), t('long', 'x'.repeat(121)), 'junk'] })] });
  assert.equal(w.after(s).filter((e) => e.type === 'tokens_changed').length, 0);            // gaining a pane is status_changed
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.tokens, [mr, t('zz', 'ok')]);
  assert.deepEqual(w.model.listAgents(viewer.caller()).agents.map((a) => a.tokens), [[mr, t('zz', 'ok')]]);
  s = w.seq();
  w.report({ instances: [w.inst({ tokens: [t('zz', 'ok'), mr] })] });
  assert.equal(w.after(s).filter((e) => e.type === 'tokens_changed').length, 0);
  w.report({ instances: [w.inst({ tokens: [t('mr_opened', '\u{F04C2} 4')] })] });
  assert.deepEqual(w.after(s).filter((e) => e.type === 'tokens_changed').map((e) => e.data),
    [{ old: [mr, t('zz', 'ok')], new: [t('mr_opened', '\u{F04C2} 4')], instance_id: 'w1:p1' }]);
  w.report({ instances: [w.inst({ tokens: Array.from({ length: 20 }, (_, i) => t(`n${String(i).padStart(2, '0')}`, 'v')) })] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.tokens.map((x) => x.name), Array.from({ length: 16 }, (_, i) => `n${String(i).padStart(2, '0')}`));
  w.report({ instances: [w.inst({ tokens: 'nope' })] });
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.tokens, []);
  s = w.seq();
  w.report({ instances: [w.inst({ tokens: [mr] })] });
  w.report({ instances: [], channels: [] });                                                // unbound: [] and no tokens_changed
  assert.deepEqual(w.model.getAgent(w.alice(), 'CIO').agent.tokens, []);
  assert.deepEqual(w.after(s).filter((e) => e.type === 'tokens_changed').map((e) => e.data.new), [[mr]]);
});

test('report: observed channel added, re-verified, moved (address_changed), gone (channel_gone) but still listed', () => {
  const w = world();
  w.hello();
  let s = w.seq();
  w.report();
  assert.deepEqual(w.after(s).filter((e) => e.type === 'address_changed').map((e) => e.data.old), [null]);
  s = w.seq();
  w.clock.ms += 30_000;
  w.report();
  assert.deepEqual(w.after(s).map((e) => e.type), []);
  const c1 = w.model.contact(w.alice(), 'CIO').channels[0];
  assert.deepEqual(c1, { id: c1.id, type: 'herdr-pane', source: 'observed', label: null, config: w.chan().config, display: w.chan().display, state: 'ok',
    node: { id: w.office.id, name: 'workstation' }, verified_at: new Date(T0 + 30_000).toISOString(), changed_at: new Date(T0).toISOString() });
  w.report({ channels: [{ ...w.chan(), display: { text: 'pane w1:p1, renamed' } }] });   // display alone is not an address change
  assert.deepEqual(w.after(s).map((e) => e.type), []);
  assert.deepEqual(w.model.contact(w.alice(), 'CIO').channels[0].display, { text: 'pane w1:p1, renamed' });
  w.report({ instances: [w.inst({ id: 'w5:p2' })], channels: [w.chan('w5:p2')] });
  const moved = w.after(s).find((e) => e.type === 'address_changed');
  assert.equal(moved.data.old.pane_id, 'w1:p1');
  assert.equal(moved.data.new.pane_id, 'w5:p2');
  assert.equal(w.model.contact(w.alice(), 'CIO').channels[0].config.pane_id, 'w5:p2');
  s = w.seq();
  w.report({ instances: [], channels: [] });
  assert.ok(w.after(s).some((e) => e.type === 'channel_gone'));
  const gone = w.model.contact(w.alice(), 'CIO');                       // states never hide a channel
  assert.equal(gone.status, 'missing');
  assert.deepEqual(gone.channels.map((c) => c.state), ['gone']);
  s = w.seq();
  w.report({ instances: [w.inst({ id: 'w5:p2' })], channels: [w.chan('w5:p2'),
    { ...w.chan(), type: 'Bad Type' }, { ...w.chan(), type: 'odd', config: 'w1:p1' }, { ...w.chan(), type: 'nosource', source: undefined },
    { ...w.chan(), type: 'big', config: { x: 'a'.repeat(16400) } }, { ...w.chan(), agent_id: w.laptop.id }] });
  assert.deepEqual(w.model.contact(w.alice(), 'CIO').channels.map((c) => [c.type, c.state]), [['herdr-pane', 'ok']]);  // back; malformed ones dropped
  assert.deepEqual(w.after(s).filter((e) => e.type === 'address_changed').map((e) => e.data.old), [null]);
});

test('report: configured channel state comes from the node; transitions logged; foreign ids ignored', () => {
  const w = world();
  w.hello();
  const ch = w.buzz();
  const rover = w.model.createAgent(w.alice(), { space: 'personal', name: 'rover', kind: 'pi', node: w.laptop.id, profile: 'pi', cwd: '/r' }).agent;
  const foreign = w.buzz(rover.id);
  const display = { text: 'Buzz #CIO (npub1abc)' };
  const iso = (ms) => new Date(ms).toISOString();
  const buzz = () => w.model.contact(w.alice(), 'CIO', 'buzz').channels[0];
  const transitions = (seq) => w.after(seq).filter((e) => /^channel_/.test(e.type));
  let s = w.seq();
  w.clock.ms += 1000;
  w.report({ channels: [w.chan(), w.att(ch.id, 'attached', { display }), w.att(foreign.id, 'attached'), w.att('no-such-id', 'attached')] });
  assert.deepEqual(buzz(), { id: ch.id, type: 'buzz', source: 'configured', label: null, config: { identity: 'CIO', npub: 'npub1abc' }, display,
    state: 'attached', verified_at: iso(T0 + 1000), changed_at: iso(T0 + 1000) });
  assert.equal(w.db.prepare('SELECT node_id FROM channels WHERE id = ?').get(ch.id).node_id, w.office.id);
  assert.equal(w.model.contact(w.alice(), rover.id).channels[0].state, 'pending');       // the laptop's agent: the office cannot set it
  assert.deepEqual(transitions(s), [{ type: 'channel_attached', data: { channel_id: ch.id, type: 'buzz', label: null, from: 'pending', to: 'attached', reason: null } }]);
  s = w.seq();
  w.clock.ms += 30_000;
  const pane = w.model.contact(w.alice(), 'CIO', 'herdr-pane').channels[0];
  w.report({ channels: [w.chan(), w.att(ch.id, 'attached', { display }), w.att(pane.id, 'attached'), w.att(ch.id, 'ok')] });
  assert.deepEqual(transitions(s), []);                                   // re-verified; an observed id and a bad state are ignored
  assert.equal(buzz().verified_at, iso(T0 + 31_000));
  assert.equal(buzz().changed_at, iso(T0 + 1000));
  assert.equal(w.model.contact(w.alice(), 'CIO', 'herdr-pane').channels[0].state, 'ok');
  const reason = 'no pinned Buzz identity /home/alice/.config/buzz-acp/agents/CIO.env';
  w.report({ channels: [w.chan(), w.att(ch.id, 'failed', { display, reason, junk: 1 })] });
  assert.equal(buzz().state, 'failed');
  assert.equal(buzz().reason, reason);
  assert.deepEqual(JSON.parse(w.db.prepare('SELECT detail FROM channels WHERE id = ?').get(ch.id).detail), { display, reason });
  w.report({ channels: [w.chan(), w.att(ch.id, 'detached', { display })] });
  assert.equal(Object.hasOwn(buzz(), 'reason'), false);
  assert.deepEqual(transitions(s).map((e) => [e.type, e.data.from, e.data.to, e.data.reason]), [
    ['channel_failed', 'attached', 'failed', reason], ['channel_detached', 'failed', 'detached', null]]);
});

test('report: sessions recorded once, bump revision; results appended; unknown result types skipped', () => {
  const w = world();
  w.hello();
  const before = w.model.desiredFor(w.office.id).revision;
  w.report({ sessions: [{ agent_id: w.cio.id, session_id: 'S9' }], results: [
    { seq: 1, agent_id: w.cio.id, type: 'launched', detail: { instance_id: 'w1:p1' } }, { seq: 2, agent_id: w.cio.id, type: 'teleported', detail: {} }] });
  const d = w.model.desiredFor(w.office.id);
  assert.equal(d.agents[0].session_id, 'S9');
  assert.ok(d.revision > before);
  w.report({ sessions: [{ agent_id: w.cio.id, session_id: 'S9' }] });
  assert.equal(w.types().filter((t) => t === 'session_recorded').length, 1);
  assert.equal(w.types().filter((t) => t === 'launched').length, 1);
  assert.ok(!w.types().includes('teleported'));
});

test('report: results carry the node\'s sequence number; a resent report records each result once', () => {
  const w = world();
  w.hello();
  const r = (seq) => ({ seq, agent_id: w.cio.id, type: 'resumed', detail: { instance_id: 'w1:p1', seq } });
  w.report({ results: [r(5), r(6)] });
  w.report({ results: [r(5), r(6), r(7)] });    // the node resends what it could not confirm, plus a new result
  w.report({ results: [r(4), { ...r(8), seq: undefined }, { ...r(9), seq: '9' }] }); // older than the last recorded; unnumbered
  w.report({ results: [r(11), r(10)] });          // out of order in one report: both are new
  const resumed = w.db.prepare("SELECT data FROM events WHERE type = 'resumed' ORDER BY seq").all().map((e) => JSON.parse(e.data).seq);
  assert.deepEqual(resumed, [5, 6, 7, 10, 11]);
});

test('report: due expiration cleanup retires once with history and an increased desired revision', () => {
  for (const instance_id of ['w1:p1', null]) {
    const w = world();
    w.hello();
    const expires_at = new Date(T0).toISOString();
    const a = w.model.updateAgent(w.alice(), w.cio.id, { expires_at, notes: 'history' }).agent;
    const s = w.seq();
    const result = { seq: 1, agent_id: a.id, type: 'expired', detail: { expires_at, instance_id } };
    w.report({ instances: [], channels: [], results: [result, result] });
    const retired = w.model.getAgent(w.alice(), a.id).agent;
    assert.equal(retired.retired_at, expires_at);
    assert.equal(retired.status, 'retired');
    assert.equal(retired.expires_at, expires_at);
    assert.equal(retired.notes, 'history');
    assert.deepEqual(w.model.desiredFor(w.office.id).agents, []);
    assert.ok(w.model.desiredFor(w.office.id).revision > a.revision);
    assert.deepEqual(w.after(s), [
      { type: 'agent_retired', data: { by: 'node', cause: 'deadline', reason: 'expired', expires_at, instance_id } },
    ]);
    assert.equal(w.model.agentRow(a.id).retired_cause, 'deadline');
    const event = w.db.prepare("SELECT actor_id, node_id, space_id FROM events WHERE type = 'agent_retired'").get();
    assert.deepEqual(event, { actor_id: w.office.id, node_id: w.office.id, space_id: w.space.work });
    const done = w.seq();
    w.report({ instances: [], channels: [], results: [result, { ...result, seq: 2 }] });
    assert.deepEqual(w.after(done), []);
    assert.equal(w.db.prepare('SELECT result_seq FROM report_cursors WHERE node_id = ?').get(w.office.id).result_seq, 2);
  }
});

test('report: expiration rejects future, null, changed, foreign, malformed and unnumbered cleanup', () => {
  const w = world();
  w.hello();
  const due = new Date(T0 - 1_000).toISOString();
  const future = new Date(T0 + 60_000).toISOString();
  let seq = 0;
  const send = (expires_at, over = {}) => w.report({ instances: [], channels: [],
    results: [{ seq: ++seq, agent_id: w.cio.id, type: 'expired', detail: { expires_at, instance_id: null }, ...over }] });
  send(due); // no configured intent
  w.model.updateAgent(w.alice(), w.cio.id, { expires_at: future });
  send(future); // the node's clock cannot make a future server deadline due
  w.model.updateAgent(w.alice(), w.cio.id, { expires_at: due });
  send(new Date(T0 - 2_000).toISOString()); // a stale deadline, even though both are due
  send(due.replace('.000Z', 'Z')); // the exact canonical configured timestamp is required
  send(due, { detail: { expires_at: due } });
  send(due, { detail: { expires_at: due, instance_id: 1 } });
  send(due, { detail: { expires_at: due, instance_id: '' } });
  send(due, { detail: { expires_at: due, instance_id: null, log: 'x'.repeat(20_000) } });
  send(due, { seq: undefined });
  send(due, { agent_id: null });
  const foreign = w.model.createAgent(w.alice(), { space: 'work', name: 'other', kind: 'omp', node: w.laptop.id,
    profile: 'omp', cwd: '/other', expires_at: due }).agent;
  send(due, { agent_id: foreign.id });
  w.model.updateAgent(w.alice(), w.cio.id, { expires_at: null });
  send(due); // clearing cancels intent
  assert.equal(w.model.agentRow(w.cio.id).retired_at, null);
  assert.equal(w.model.agentRow(foreign.id).retired_at, null);
  assert.equal(w.types().includes('agent_retired'), false);
});

test('report: expiration failure is observable and retryable, never a generic retire change', () => {
  const w = world();
  w.hello();
  const expires_at = new Date(T0).toISOString();
  w.model.updateAgent(w.alice(), w.cio.id, { expires_at });
  const detail = { expires_at, instance_id: 'w1:p1', error: 'close failed' };
  const s = w.seq();
  w.report({ instances: [], channels: [], results: [{ seq: 1, agent_id: w.cio.id, type: 'expire_failed', detail }],
    agent_changes: [{ op: 'retire', agent_id: w.cio.id, cause: 'owner', reason: 'expired', instance_id: 'w1:p1', path: '/a/cio' },
      { op: 'retire', agent_id: w.cio.id, cause: 'program', reason: 'expired', instance_id: 'w1:p1' }] });
  assert.deepEqual(w.after(s), [{ type: 'expire_failed', data: detail }]);
  assert.equal(w.model.agentRow(w.cio.id).retired_at, null);
  w.report({ instances: [], channels: [], results: [{ seq: 2, agent_id: w.cio.id, type: 'expired', detail: { expires_at, instance_id: 'w1:p1' } }] });
  assert.ok(w.model.agentRow(w.cio.id).retired_at);
});

test('report: channel changes seen in herdr (by hand) add and remove configured channels of the node\'s own agents', () => {
  const w = world();
  w.hello(w.office.id, { channel_types: ['herdr-pane', 'buzz'] });
  const other = w.model.createAgent(w.alice(), { space: 'work', name: 'CFO', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/a/cfo' }).agent;
  const cfg = { identity: 'cio', npub: 'npub1x', relay: 'wss://r', channel: 'ch-1' };
  const before = w.seq();
  w.report({ channel_changes: [
    { op: 'add', agent_id: w.cio.id, type: 'buzz', config: cfg },
    { op: 'add', agent_id: other.id, type: 'buzz', config: cfg },               // not this node's agent
    { op: 'add', agent_id: w.cio.id, type: 'slack', config: { c: 1 } },          // no plug-in for it on this node
    { op: 'add', agent_id: w.cio.id, type: 'buzz', config: ['not', 'an', 'object'] },
  ] });
  const desired = () => w.model.desiredFor(w.office.id).agents[0].channels;
  assert.deepEqual(desired().map((c) => [c.type, c.config]), [['buzz', cfg]]);
  assert.deepEqual(w.model.desiredFor(w.laptop.id).agents[0].channels, []);
  // resent (the node repeats it until desired shows it): still one
  w.report({ channel_changes: [{ op: 'add', agent_id: w.cio.id, type: 'buzz', config: { identity: 'another' } }] });
  assert.equal(desired().length, 1);
  const id = desired()[0].id;
  w.report({ channel_changes: [{ op: 'remove', agent_id: w.cio.id, channel_id: id }, { op: 'remove', agent_id: w.cio.id, channel_id: id }] });
  assert.deepEqual(desired(), []);
  const evs = w.after(before).filter((e) => e.type.startsWith('channel_'));
  assert.deepEqual(evs.map((e) => [e.type, e.data.by, e.data.type]), [['channel_added', 'hand', 'buzz'], ['channel_removed', 'hand', 'buzz']]);
});

test('report: a node cannot remove a channel of another node\'s agent, nor an observed one', () => {
  const w = world();
  w.hello(w.office.id, { channel_types: ['herdr-pane', 'buzz'] });
  const other = w.model.createAgent(w.alice(), { space: 'work', name: 'CFO', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/a/cfo' }).agent;
  const theirs = w.buzz('CFO');
  w.report();
  const pane = w.db.prepare("SELECT id FROM channels WHERE source = 'observed'").get().id;
  w.report({ channel_changes: [{ op: 'remove', agent_id: other.id, channel_id: theirs.id }, { op: 'remove', agent_id: w.cio.id, channel_id: theirs.id },
    { op: 'remove', agent_id: w.cio.id, channel_id: pane }] });
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM channels').get().n, 2);
});

test('report: conflict logged when it appears, stored on the node, degrades health', () => {
  const w = world();
  w.hello();
  const conflicts = [{ agent_id: w.cio.id, instance_ids: ['w1:p1', 'w2:p1'] }];
  w.report({ conflicts });
  w.report({ conflicts });
  assert.equal(w.types().filter((t) => t === 'conflict').length, 1);
  assert.deepEqual(w.model.getNode(w.alice(), w.office.id).node.conflicts, conflicts);
  assert.deepEqual(w.model.health().issues, [{ reason: 'conflict', node: 'workstation', agent: 'CIO', agent_id: w.cio.id }]);
  w.report();
  assert.equal(w.model.health().status, 'ok');
});

test('contact: 404 unknown, 403 without contact, configured before observed, type filter, 409 only with no channel at all', () => {
  const w = world();
  w.hello();
  const bare = errOf(() => w.model.contact(w.alice(), 'CIO'));
  assert.equal(bare.code, 'no_channel');
  assert.deepEqual(bare.extra, { status: 'missing' });
  w.report();
  w.buzz();
  const c = w.model.contact(w.alice(), 'CIO');
  assert.deepEqual(c.agent, { id: w.cio.id, name: 'CIO', space: 'work' });
  assert.equal(c.status, 'working');
  assert.deepEqual(c.channels.map((x) => [x.type, x.state]), [['buzz', 'pending'], ['herdr-pane', 'ok']]);
  assert.equal(c.channels[0].display, null);                                // no node report yet
  assert.equal(c.channels[0].node, undefined);
  const pane = c.channels[1];
  assert.deepEqual(pane.node, { id: w.office.id, name: 'workstation' });
  assert.deepEqual(pane.display, w.chan().display);                        // exactly as the node described it
  assert.deepEqual(w.model.contact(w.alice(), 'CIO', 'herdr-pane').channels.map((x) => x.type), ['herdr-pane']);
  assert.equal(codeOf(() => w.model.contact(w.alice(), 'CIO', 'slack')), 'no_channel');
  assert.equal(codeOf(() => w.model.contact(w.alice(), 'nobody')), 'not_found');
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(codeOf(() => w.model.contact(viewer.caller(), 'CIO')), 'forbidden');
  const member = w.person('m', [{ role: 'member', object_type: 'agent', object: { agent: w.cio.id } }]);
  assert.equal(w.model.contact(member.caller(), 'CIO').channels.length, 2);
  w.clock.ms += 120_000;                                                     // node stale: channels read as last reported
  assert.deepEqual(w.model.contact(w.alice(), 'CIO').channels.map((x) => x.state), ['pending', 'ok']);
});

test('nodes: owner sees detail; someone who sees an agent there sees the node without detail; others nothing', () => {
  const w = world();
  w.hello();
  w.report();
  assert.deepEqual(w.model.listNodes(w.alice()).nodes.map((n) => n.name), ['laptop', 'workstation']);
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'agent', object: { agent: w.cio.id } }]);
  const [n] = w.model.listNodes(viewer.caller()).nodes;
  assert.equal(n.name, 'workstation');
  assert.equal(n.agent_count, 1);
  assert.equal(n.untracked, undefined);
  assert.equal(codeOf(() => w.model.getNode(viewer.caller(), w.laptop.id)), 'not_found');
  const nodeViewer = w.person('nv', [{ role: 'viewer', object_type: 'node', object: { node: w.laptop.id } }]);
  assert.deepEqual(w.model.getNode(nodeViewer.caller(), w.laptop.id).node.untracked, []);
});

test('events: only what the caller may see; next resumes past hidden pages', () => {
  const w = world();
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'personal' } }]);
  const hidden = w.model.visibleEvents(viewer.caller(), { since: 0 });
  assert.ok(hidden.events.every((e) => e.agent_id !== w.cio.id));
  const mine = w.model.visibleEvents(w.alice(), { agent: 'CIO' });
  assert.deepEqual(mine.events.map((e) => e.type), ['agent_created']);
  assert.equal(mine.events[0].data.agent.name, 'CIO');
  const page = w.model.visibleEvents(viewer.caller(), { since: 0, limit: 2 });
  assert.equal(page.next, w.db.prepare('SELECT seq FROM events ORDER BY seq LIMIT 1 OFFSET 1').get().seq);
});

test('events: limit is a whole number from 1 to 1000; anything else is the default 500', () => {
  const w = world();
  w.model.tx(() => {
    for (let i = 0; i < 1100; i += 1) w.model.append({ type: 'launched', actor_id: w.office.id, node_id: w.office.id, agent_id: w.cio.id, space_id: w.space.work });
  });
  const count = (limit) => w.model.visibleEvents(w.alice(), { limit }).events.length;
  assert.deepEqual(['-1', '0', '1.5', '2.9', '1000', '2000', 'abc', '', undefined].map(count), [1, 1, 1, 2, 1000, 1000, 500, 500, 500]);
});

test('events: order=desc reads newest first; next is the highest seq returned, or since when nothing matched', () => {
  const w = world();
  const last = w.seq();
  const page = w.model.visibleEvents(w.alice(), { order: 'desc', limit: 3 });
  assert.deepEqual(page.events.map((e) => e.seq), [last, last - 1, last - 2]);
  assert.equal(page.next, last);
  assert.deepEqual(w.model.visibleEvents(w.alice(), { order: 'desc', since: last - 1 }).events.map((e) => e.seq), [last]);
  assert.deepEqual(w.model.visibleEvents(w.alice(), { order: 'desc', since: last }), { events: [], next: last, prev: null });
  assert.deepEqual(w.model.visibleEvents(w.alice(), { order: 'desc', agent: 'CIO' }).events.map((e) => e.type), ['agent_created']);
  assert.deepEqual(w.model.visibleEvents(w.alice(), { order: 'asc', limit: 1 }).events.map((e) => e.seq), [1]);
  assert.equal(codeOf(() => w.model.visibleEvents(w.alice(), { order: 'sideways' })), 'bad_request');
});

test('events: before steps over entirely hidden pages and excludes newer arrivals; both filters and since still apply', () => {
  const w = world();
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'personal' } }]).caller();
  const since = w.seq();
  const add = (space_id, agent_id = null) => w.model.tx(() => w.model.append({ type: 'agent_changed', actor_id: w.office.id, space_id, agent_id })).seq;
  const visible = add(w.space.personal);
  const older = add(w.space.work, w.cio.id);
  add(w.space.work);
  const last = add(w.space.work, w.cio.id);
  const page = w.model.visibleEvents(viewer, { order: 'desc', since, limit: 3 });
  assert.deepEqual(page, { events: [], next: last, prev: older });
  add(w.space.personal);
  const end = w.model.visibleEvents(viewer, { since, before: page.prev, limit: 1 });
  assert.deepEqual(end.events.map((e) => e.seq), [visible]);
  assert.equal(end.prev, null);
  const filters = { agent: 'CIO', space: 'work', since, limit: 1 };
  const first = w.model.visibleEvents(w.alice(), { ...filters, order: 'desc' });
  assert.equal(first.prev, last);
  const second = w.model.visibleEvents(w.alice(), { ...filters, before: first.prev });
  assert.deepEqual(second.events.map((e) => e.seq), [older]);
  assert.equal(second.prev, null);
  for (const q of [{ before: '' }, { before: '-1' }, { before: '1.5' }, { before: '9007199254740992' }, { before: 3, order: 'asc' }]) {
    assert.equal(codeOf(() => w.model.visibleEvents(w.alice(), q)), 'bad_request');
  }
});

test('events: channel settings, addresses and attach reasons only to callers who may contact the agent; others get the bare event', () => {
  const w = world();
  w.hello(w.office.id, { channel_types: ['herdr-pane', 'buzz'] });
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const member = w.person('m', [{ role: 'member', object_type: 'agent', object: { agent: w.cio.id } }]);
  const s = w.seq();
  w.report({ channels: [{ ...w.chan(), label: 'w1:p1 · cio' }] });
  const ch = w.buzz();
  w.model.updateChannel(w.alice(), 'CIO', ch.id, { config: { identity: 'CIO', npub: 'npub1xyz' } });
  w.report({ channels: [w.chan(), w.att(ch.id, 'failed', { reason: 'no pinned Buzz identity /home/alice/.config/buzz/CIO.env' })] });
  w.report({ channels: [w.chan(), w.att(ch.id, 'attached', { label: '#cio' })] });
  w.report({ channels: [w.chan(), w.att(ch.id, 'detached', { label: '#cio' })] });
  w.report({ channel_changes: [{ op: 'remove', agent_id: w.cio.id, channel_id: ch.id }] });
  w.report({ instances: [], channels: [] });
  const TYPES = ['address_changed', 'channel_added', 'channel_changed', 'channel_failed', 'channel_attached', 'channel_detached', 'channel_removed', 'channel_gone'];
  const seen = (who) => w.model.visibleEvents(who.caller(), { since: s }).events.filter((e) => TYPES.includes(e.type));
  const stored = w.after(s).filter((e) => TYPES.includes(e.type));
  assert.deepEqual(stored.map((e) => e.type), TYPES);
  assert.deepEqual(seen(member).map((e) => e.data), stored.map((e) => e.data));
  assert.equal(seen(member)[0].data.new.pane_id, 'w1:p1');
  const pane = stored[0].data.channel_id;
  const bare = seen(viewer);
  assert.deepEqual(bare.map((e) => [e.type, e.agent_id]), TYPES.map((t) => [t, w.cio.id]));       // still told, so a client refetches
  assert.deepEqual(bare.map((e) => e.data), [
    { channel_id: pane, type: 'herdr-pane', label: 'w1:p1 · cio' }, // where it lives now: what a viewer reads on the agent anyway
    { channel_id: ch.id, type: 'buzz' }, { channel_id: ch.id },
    // a configured channel is named by the node that attaches it: the label comes with its state, for every reader
    { channel_id: ch.id, type: 'buzz', label: null, from: 'pending', to: 'failed' }, { channel_id: ch.id, type: 'buzz', label: '#cio', from: 'failed', to: 'attached' },
    { channel_id: ch.id, type: 'buzz', label: '#cio', from: 'attached', to: 'detached' }, { channel_id: ch.id, type: 'buzz', by: 'hand' },
    { channel_id: pane, type: 'herdr-pane' },
  ]);
  assert.deepEqual(w.model.eventFor(viewer.caller(), w.model.eventsAfter(s).find((e) => e.type === 'channel_added')).data, { channel_id: ch.id, type: 'buzz' });
  assert.equal(w.after(s).find((e) => e.type === 'channel_added').data.config.npub, 'npub1abc');   // the log itself is untouched
});

test('events: untracked panes only to the node owner and holders of a grant on the node; a gone channel belongs to its agent, retired or moved', () => {
  const w = world();
  w.hello(w.office.id, { accepted_spaces: ['work', 'personal'] });
  const secret = w.model.createAgent(w.alice(), { space: 'personal', name: 'secret', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/home/alice/secret' }).agent;
  const bob = w.person('bob', [{ role: 'viewer', object_type: 'agent', object: { agent: w.cio.id } }]);
  const nodeViewer = w.person('nv', [{ role: 'viewer', object_type: 'node', object: { node: w.office.id } }]);
  const hers = (o = {}) => w.inst({ id: 'w2:p1', agent_id: secret.id, name: 'secret', cwd: '/home/alice/secret', ...o });
  w.report({ instances: [w.inst(), hers()], channels: [w.chan(), w.chan('w2:p1', secret.id)] });
  let s = w.seq();
  w.model.retireAgent(w.alice(), secret.id);
  w.report({ instances: [w.inst(), hers({ agent_id: null })], channels: [w.chan()] });   // her pane is untracked now, her channel gone
  // a row written before channel_gone named its agent
  w.model.tx(() => w.model.append({ type: 'channel_gone', actor_id: w.office.id, node_id: w.office.id,
    data: { channel_id: 'c', agent_id: secret.id, type: 'herdr-pane', config: { pane_id: 'w2:p1' } } }));
  const seen = (who, type) => w.model.visibleEvents(who, { since: s }).events.filter((e) => e.type === type);
  assert.deepEqual(w.model.visibleEvents(bob.caller(), { since: s }).events, []);
  assert.equal(w.model.getNode(bob.caller(), w.office.id).node.untracked, undefined);
  assert.deepEqual(seen(w.alice(), 'untracked_seen').map((e) => e.data.cwd), ['/home/alice/secret']);
  assert.equal(seen(nodeViewer.caller(), 'untracked_seen').length, 1);
  const [gone, legacy] = seen(w.alice(), 'channel_gone');
  assert.deepEqual([gone.agent_id, gone.space_id, gone.node_id], [secret.id, w.space.personal, w.office.id]);
  assert.equal(gone.data.config.pane_id, 'w2:p1');
  assert.equal(legacy.data.config.pane_id, 'w2:p1');
  assert.deepEqual(seen(nodeViewer.caller(), 'channel_gone').map((e) => e.data), [{ channel_id: gone.data.channel_id, type: 'herdr-pane' }, { channel_id: 'c', type: 'herdr-pane' }]);
  s = w.seq();
  w.model.updateAgent(w.alice(), w.cio.id, { node: w.laptop.id });           // moved away: the old node's report ends its channel there
  w.report({ instances: [], channels: [] });
  const [moved] = seen(bob.caller(), 'channel_gone');
  assert.deepEqual([moved.agent_id, moved.space_id, moved.node_id, Object.keys(moved.data)], [w.cio.id, w.space.work, w.office.id, ['channel_id', 'type']]);
});

test('events: a grant is told to those who may list grants on its object and to the principal it names, nobody else', () => {
  const w = world();
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const workOwner = w.person('wo', [{ role: 'owner', object_type: 'space', object: { space: 'work' } }]);
  const s = w.seq();
  const carol = w.person('carol', [{ role: 'member', object_type: 'space', object: { space: 'work' } },
    { role: 'viewer', object_type: 'agent', object: { agent: w.cio.id } }, { role: 'operator', object_type: 'node', object: { node: w.office.id } }]);
  const spaceGrant = w.model.listGrants(w.alice(), 'space:work').grants.find((g) => g.subject.principal === carol.id);
  w.model.revokeGrant(w.alice(), spaceGrant.id);
  const seen = (who) => w.model.visibleEvents(who.caller(), { since: s }).events.filter((e) => e.type.startsWith('grant_'))
    .map((e) => (e.type === 'grant_issued' ? `${e.data.role} on ${e.data.object_type}` : e.type));
  const all = ['member on space', 'viewer on agent', 'operator on node', 'grant_revoked'];
  assert.deepEqual(seen({ caller: w.alice }), all);
  assert.deepEqual(seen(carol), all);                                         // her own, as GET /v1/me shows them
  assert.deepEqual(seen(workOwner), ['member on space', 'viewer on agent', 'grant_revoked']);   // admin on the space and its agents, not on the node
  assert.deepEqual(seen(viewer), []);                                         // sees the space, the agent and the node, but not who holds what
  assert.equal(codeOf(() => w.model.listGrants(viewer.caller(), 'space:work')), 'forbidden');
});

test('health: missing counts from the newest create, edit or status change, whatever else was logged since', () => {
  const w = world();
  w.hello();
  w.report();
  w.report({ instances: [], channels: [] });                                 // missing from T0
  w.clock.ms += 200_000;
  w.hello();
  w.model.updateAgent(w.alice(), w.cio.id, { notes: 'moved desks' });       // an edit restarts the five minutes
  w.clock.ms += 200_000;
  w.hello();
  w.buzz();                                                                  // not one of those events: the five minutes keep running
  assert.equal(w.model.health().status, 'ok');
  w.clock.ms += 101_000;
  w.hello();
  assert.deepEqual(w.model.health().issues.map((i) => i.reason), ['missing']);
});

test('nodes: accepted spaces are named only to callers who may see them; the owner and holders of a grant on the node see all', () => {
  const w = world();
  w.hello(w.office.id, { accepted_spaces: ['work', 'personal'] });
  const onAgent = { role: 'viewer', object_type: 'agent', object: { agent: w.cio.id } };
  const bob = w.person('bob', [onAgent]);
  const both = w.person('both', [onAgent, { role: 'viewer', object_type: 'space', object: { space: 'personal' } }]);
  const nodeViewer = w.person('nv', [{ role: 'viewer', object_type: 'node', object: { node: w.office.id } }]);
  const accepted = (caller) => w.model.getNode(caller, w.office.id).node.accepted_spaces;
  assert.deepEqual(accepted(bob.caller()), ['work']);
  assert.deepEqual(w.model.listNodes(bob.caller()).nodes.map((n) => n.accepted_spaces), [['work']]);
  for (const caller of [both.caller(), nodeViewer.caller(), w.alice()]) assert.deepEqual(accepted(caller), ['work', 'personal']);
});

test('report: a session that is not safe as one command-line argument is ignored, on the agent and on its pane', () => {
  const w = world();
  w.hello();
  w.report({ instances: [w.inst({ session_id: '--dangerously-skip' })], sessions: [{ agent_id: w.cio.id, session_id: '--dangerously-skip' }] });
  w.report({ instances: [w.inst({ session_id: 'S\n1' })], sessions: [{ agent_id: w.cio.id, session_id: 'S\n1' }] });
  assert.equal(w.model.agentRow(w.cio.id).session_id, null);
  assert.equal(w.db.prepare('SELECT session_id FROM instances').get().session_id, null);
  assert.ok(!w.types().includes('session_recorded'));
  w.report({ instances: [w.inst({ session_id: 'S1' })], sessions: [{ agent_id: w.cio.id, session_id: 'S1' }] });
  assert.equal(w.model.agentRow(w.cio.id).session_id, 'S1');
});

test('what a node sends into the registry and its log is bounded: versions, a result detail; an instance address is not stored', () => {
  const w = world();
  const big = 'x'.repeat(20_000);
  const s = w.seq();
  w.hello(w.office.id, { versions: { node: '0.2.0', herdr: big, [big]: '1', plugin: 7 }, last_revision: big });
  assert.deepEqual(w.model.getNode(w.alice(), w.office.id).node.versions, { node: '0.2.0' });
  assert.deepEqual(w.after(s), [{ type: 'node_connected', data: { versions: { node: '0.2.0' }, last_revision: null } }]);
  w.hello(w.office.id, { versions: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`v${i}`, '1'])), last_revision: 3 });
  assert.equal(Object.keys(w.model.getNode(w.alice(), w.office.id).node.versions).length, 16);
  assert.equal(w.after(s)[1].data.last_revision, 3);
  w.report({ instances: [w.inst({ address: { socket_path: big } })], channel_changes: [{ op: 'add', agent_id: w.cio.id, type: ['buzz'], config: {} }],
    channels: [{ ...w.chan(), type: ['herdr-pane'] }], results: [
      { seq: 1, agent_id: w.cio.id, type: 'launched', detail: { instance_id: 'w1:p1', log: big } },
      { seq: 2, agent_id: w.cio.id, type: 'resumed', detail: 'text' },
      { seq: 3, agent_id: w.cio.id, type: 'renamed', detail: { instance_id: 'w1:p1' } }] });
  assert.equal(JSON.stringify(w.db.prepare('SELECT * FROM instances').get()).includes('socket_path'), false);
  assert.deepEqual(w.after(s).filter((e) => ['launched', 'resumed', 'renamed'].includes(e.type)).map((e) => e.data), [{}, {}, { instance_id: 'w1:p1' }]);
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM channels').get().n, 0);   // a type that is not a string is no channel
  assert.ok(w.db.prepare('SELECT MAX(LENGTH(data)) n FROM events').get().n < 1000);
});

test('healthRules: the spec §9 table', () => {
  const node = (o) => ({ id: 'n', name: 'office', state: 'online', conflicts: [], ...o });
  const agent = (o) => ({ id: 'a', name: 'cio', node_id: 'n', status: 'idle', missing_since: null, ...o });
  const run = (nodes, agents, refused = [], now = 0) => healthRules({ nodes, agents, refused }, now);
  assert.deepEqual(run([node()], [agent()]), { status: 'ok', issues: [] });
  assert.deepEqual(run([node({ state: 'offline' })], [agent({ status: 'node_offline' })]),
    { status: 'critical', issues: [{ reason: 'node_offline', node: 'office', agent: 'cio', agent_id: 'a' }] });
  assert.equal(run([node({ state: 'offline' })], []).status, 'ok');                       // offline node without enabled agents
  assert.equal(run([node({ state: 'stale' })], []).status, 'degraded');
  assert.equal(run([node({ conflicts: [{ agent_id: 'a' }] })], [agent()]).status, 'degraded');
  const missing = agent({ status: 'missing', missing_since: new Date(0).toISOString() });
  assert.equal(run([node()], [missing], [], 299_000).status, 'ok');
  assert.deepEqual(run([node()], [missing], [], 301_000).issues, [{ reason: 'missing', node: 'office', agent: 'cio', agent_id: 'a' }]);
  assert.deepEqual(run([node()], [agent()], [{ agent_id: 'a', node_id: 'n' }, { agent_id: 'a', node_id: 'n' }]).issues,
    [{ reason: 'launch_refused', node: 'office', agent: 'cio', agent_id: 'a' }]);
});

test('healthRules: a node that may sleep is not an issue while it is not online; once online it counts as usual', () => {
  const node = (o) => ({ id: 'n', name: 'laptop', state: 'offline', may_sleep: true, conflicts: [], ...o });
  const agent = (o) => ({ id: 'a', name: 'cio', node_id: 'n', status: 'node_offline', missing_since: null, ...o });
  const run = (nodes, agents, now = 0) => healthRules({ nodes, agents, refused: [] }, now);
  assert.deepEqual(run([node()], [agent()]), { status: 'ok', issues: [] });                        // offline, enabled agents
  assert.equal(run([node({ may_sleep: false })], [agent()]).status, 'critical');                    // a normal node: unchanged
  const missing = agent({ status: 'missing', missing_since: new Date(0).toISOString() });
  assert.deepEqual(run([node({ state: 'stale' })], [missing], 301_000), { status: 'ok', issues: [] }); // stale: asleep too
  assert.deepEqual(run([node({ state: 'online' })], [missing], 301_000),
    { status: 'degraded', issues: [{ reason: 'missing', node: 'laptop', agent: 'cio', agent_id: 'a' }] });
  assert.equal(run([node({ state: 'online', conflicts: [{ agent_id: 'a' }] })], [agent({ status: 'idle' })]).status, 'degraded');
});

test('health: an offline node that may sleep with enabled agents is ok; without may_sleep it is critical', () => {
  const w = world();
  w.hello(w.office.id, { may_sleep: true });
  w.model.nodeDisconnected(w.office.id);
  w.clock.ms += 601_000;
  assert.equal(w.model.getAgent(w.alice(), w.cio.id).agent.status, 'node_offline');
  assert.equal(w.model.getNode(w.alice(), w.office.id).node.state, 'offline');
  assert.deepEqual(w.model.health(), { status: 'ok', issues: [] });
  w.hello();
  w.model.nodeDisconnected(w.office.id);
  w.clock.ms += 601_000;
  assert.equal(w.model.health().status, 'critical');
});

test('healthRules: channel_not_attached', () => {
  const node = { id: 'n', name: 'office', state: 'online', conflicts: [] };
  const agent = (o) => ({ id: 'a', name: 'cio', node_id: 'n', status: 'working', missing_since: null, running_since: null, ...o });
  const chan = (o) => ({ agent_id: 'a', type: 'buzz', state: 'pending', reason: null, changed_at: new Date(0).toISOString(), ...o });
  const run = (agents, channels, now) => healthRules({ nodes: [node], agents, refused: [], channels }, now);
  const issue = (o) => ({ reason: 'channel_not_attached', node: 'office', agent: 'cio', agent_id: 'a', channel_type: 'buzz', state: 'pending', detail_reason: null, ...o });
  assert.equal(run([agent()], [chan()], 299_000).status, 'ok');
  assert.deepEqual(run([agent()], [chan()], 301_000), { status: 'degraded', issues: [issue()] });
  assert.equal(run([agent()], [chan({ state: 'attached' })], 10_000_000).status, 'ok');
  const why = 'no plug-in "slack" on this node';
  assert.deepEqual(run([agent()], [chan({ type: 'slack', state: 'failed', reason: why })], 1000).issues,           // failed counts at once
    [issue({ channel_type: 'slack', state: 'failed', detail_reason: why })]);
  const relaunched = agent({ running_since: new Date(200_000).toISOString() });                                  // the clock restarts when the instance appears
  assert.equal(run([relaunched], [chan({ state: 'detached' })], 301_000).status, 'ok');
  assert.deepEqual(run([relaunched], [chan({ state: 'detached' })], 501_000).issues, [issue({ state: 'detached' })]);
  for (const status of ['exited', 'missing']) assert.equal(run([agent({ status })], [chan({ state: 'failed' })], 1000).status, 'ok');
  assert.equal(run([], [chan({ state: 'failed' })], 1000).status, 'ok');                                         // disabled or retired: not in agents
});

test('health: channel_not_attached once a running agent waited 5 min; failed at once; restarts on relaunch; detail off', () => {
  const w = world();
  w.hello();
  w.report();                                                                // CIO running since T0
  const ch = w.buzz();
  const tick = (ms, o) => { w.clock.ms += ms; w.hello(); w.report(o); };
  tick(240_000);
  assert.equal(w.model.health().status, 'ok');                              // pending for 4 min
  tick(61_000);
  assert.deepEqual(w.model.health().issues, [{ reason: 'channel_not_attached', node: 'workstation', agent: 'CIO', agent_id: w.cio.id,
    channel_type: 'buzz', state: 'pending', detail_reason: null }]);
  w.report({ channels: [w.chan(), w.att(ch.id, 'attached')] });
  assert.equal(w.model.health().status, 'ok');
  const reason = 'no pinned Buzz identity /home/alice/.config/buzz-acp/agents/CIO.env';
  w.report({ channels: [w.chan(), w.att(ch.id, 'failed', { reason })] });
  assert.deepEqual(w.model.health().issues.map((i) => [i.state, i.detail_reason]), [['failed', reason]]);
  assert.deepEqual(w.model.health({ detail: false }).issues,
    [{ reason: 'channel_not_attached', node: 'workstation', agent_id: w.cio.id, channel_type: 'buzz', state: 'failed' }]);
  w.report({ instances: [w.inst({ status: 'exited' })], channels: [w.chan(), w.att(ch.id, 'detached')] });
  assert.equal(w.model.health().status, 'ok');                              // not running: nothing to attach
  tick(600_000, { instances: [w.inst({ status: 'exited' })], channels: [w.chan(), w.att(ch.id, 'detached')] });
  tick(1000, { channels: [w.chan(), w.att(ch.id, 'detached')] });           // relaunched; detached for 10 min already
  assert.equal(w.model.health().status, 'ok');
  tick(301_000, { channels: [w.chan(), w.att(ch.id, 'detached')] });
  assert.deepEqual(w.model.health().issues.map((i) => i.state), ['detached']);
  tick(1000, { instances: [w.inst({ status: 'idle' })], channels: [w.chan(), w.att(ch.id, 'detached')] });
  assert.deepEqual(w.model.health().issues.map((i) => i.state), ['detached']);   // working → idle is not a relaunch
});

test('health: offline → critical, online + bound → ok, missing > 5 min, launch_refused for an hour, detail off', () => {
  const w = world();
  assert.equal(w.model.health().status, 'critical');
  w.model.updateAgent(w.alice(), w.cio.id, { enabled: false });
  assert.equal(w.model.health().status, 'ok');                              // offline node, nothing enabled on it
  w.model.updateAgent(w.alice(), w.cio.id, { enabled: true });
  w.hello();
  w.report();
  assert.deepEqual(w.model.health(), { status: 'ok', issues: [] });
  w.report({ instances: [], channels: [] });
  w.clock.ms += 301_000;
  w.hello();
  assert.deepEqual(w.model.health().issues.map((i) => i.reason), ['missing']);
  w.report({ instances: [w.inst()], results: [{ seq: 1, agent_id: w.cio.id, type: 'launch_refused', detail: { reason: 'space not accepted' } }] });
  assert.deepEqual(w.model.health({ detail: false }).issues, [{ reason: 'launch_refused', node: 'workstation', agent_id: w.cio.id }]);
  w.clock.ms += 3601_000;
  w.hello();
  w.report();
  assert.equal(w.model.health().status, 'ok');
});

test('metrics: per agent up, per node connection/age/conflicts/untracked, channels by type and state', () => {
  const w = world();
  w.hello();
  w.report();
  w.buzz();
  w.clock.ms += 5_000;
  assert.deepEqual(w.model.metrics(), {
    agents: [{ space: 'work', agent_id: w.cio.id, name: 'CIO', node: 'workstation', kind: 'omp', up: true }],
    nodes: [
      { node: 'laptop', connected: false, last_seen_seconds: -1, conflicts: 0, untracked: 0 },
      { node: 'workstation', connected: true, last_seen_seconds: 5, conflicts: 0, untracked: 0 },
    ],
    channels: [{ type: 'buzz', state: 'pending', count: 1 }, { type: 'herdr-pane', state: 'ok', count: 1 }],
    usage: [],
  });
});

test('sweepNodes: node_stale then node_offline, once each; first sweep only seeds', () => {
  const w = world();
  w.hello();
  w.model.sweepNodes();
  w.clock.ms += 100_000;
  w.model.sweepNodes();
  w.model.sweepNodes();
  w.clock.ms += 600_000;
  w.model.sweepNodes();
  const types = w.types().filter((t) => t === 'node_stale' || t === 'node_offline');
  assert.deepEqual(types, ['node_stale', 'node_offline']);
});

// ---- agent_changes: registered agents, links, retires
function workers() {
  const w = world();
  w.hello();
  w.worker = (o = {}) => w.inst({ id: 'w8:p1', workspace_label: 'CIO-68', cwd: '/w/a', kind: 'omp', name: 'cio-68', status: 'working', session_id: 'S8', agent_id: null, ...o });
  w.reg = (o = {}) => ({ op: 'register', instance_id: 'w8:p1', name: 'CIO-68', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp',
    workspace_label: 'CIO-68', session_id: 'S8', reports_to: w.cio.id, ...o });
  w.revision = () => w.model.desiredFor(w.office.id).revision;
  // a report built on the node's current desired state unless `revision` says otherwise
  w.changes = (agentChanges, instances = [w.inst(), w.worker()], revision = w.revision()) => w.report({ instances, agent_changes: agentChanges, revision });
  w.live = () => w.db.prepare('SELECT * FROM agents WHERE retired_at IS NULL ORDER BY created_at, id').all();
  w.named = (name) => w.db.prepare('SELECT * FROM agents WHERE name = ? AND retired_at IS NULL').get(name);
  return w;
}

test('agent_changes register: an agent like adoption, bound to the pane, reporting to its manager, not relaunched on exit; events by the node; desired has it', () => {
  const w = workers();
  const seq = w.seq();
  w.changes([w.reg()]);
  const a = w.named('CIO-68');
  assert.deepEqual([a.space_id, a.node_id, a.kind, a.profile, a.cwd, a.workspace_label, a.session_id, a.enabled, a.resume, a.relaunch_on_exit, a.reports_to],
    [w.space.work, w.office.id, 'omp', 'omp', '/w/a', 'CIO-68', 'S8', 1, 1, 0, w.cio.principal_id]);
  assert.equal(w.db.prepare("SELECT agent_id FROM instances WHERE id = 'w8:p1'").get().agent_id, a.id);
  const evs = w.db.prepare('SELECT type, actor_id, agent_id, node_id, data FROM events WHERE seq > ? AND agent_id = ? ORDER BY seq').all(seq, a.id);
  assert.deepEqual(evs.map((e) => e.type), ['adopted', 'reports_to_changed', 'status_changed']);
  assert.ok(evs.every((e) => e.actor_id === w.office.id && e.node_id === w.office.id));
  const adopted = JSON.parse(evs[0].data);
  assert.deepEqual([adopted.instance_id, adopted.by, adopted.reason], ['w8:p1', 'node', 'worktree']);
  assert.deepEqual(JSON.parse(evs[1].data), { old: null, new: w.cio.principal_id, by: 'node', reason: 'worktree' });
  // the agent's first status, as the pane showed it when it was registered: the log says since when it runs
  assert.deepEqual(JSON.parse(evs[2].data), { old: 'missing', new: w.db.prepare("SELECT status FROM instances WHERE id = 'w8:p1'").get().status, instance_id: 'w8:p1' });
  const d = w.model.desiredFor(w.office.id);
  assert.equal(d.agents.find((x) => x.id === a.id).reports_to, w.cio.principal_id);
  assert.equal(d.agents.find((x) => x.id === w.cio.id).reports_to, null);
  assert.deepEqual(d.bindings[a.id], { instance_id: 'w8:p1', uid: 't1' });
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.reports_to.name, 'CIO');
});

test('agent_changes register: a resent item creates nothing twice, before or after the node reports the binding', () => {
  const w = workers();
  const stale = w.revision();
  w.changes([w.reg()]);
  const a = w.named('CIO-68');
  const count = () => w.db.prepare('SELECT COUNT(*) n FROM agents').get().n;
  const before = count();
  const events = w.db.prepare('SELECT COUNT(*) n FROM events WHERE type IN (?, ?)').pluck();
  const logged = events.get('adopted', 'reports_to_changed');
  const statuses = () => w.db.prepare("SELECT data FROM events WHERE type = 'status_changed' AND agent_id = ? ORDER BY seq").all(a.id).map((e) => JSON.parse(e.data));
  assert.equal(statuses().length, 1);
  w.changes([w.reg()], undefined, stale);                        // the node had not seen the binding yet: pane unbound again
  w.changes([w.reg()], [w.inst(), w.worker({ agent_id: a.id })]); // and once it has
  w.changes([w.reg(), w.reg()]);                                 // twice in one report
  w.changes([w.reg()]);                                          // a current report showing the pane unbound: its session is a's
  assert.equal(count(), before);
  assert.equal(events.get('adopted', 'reports_to_changed'), logged);
  // the first status was logged once, with the registration; later ones continue from it
  assert.deepEqual(statuses()[0], { old: 'missing', new: statuses()[0].new, instance_id: 'w8:p1' });
  assert.ok(statuses().slice(1).every((s, i, rest) => s.old === (i ? rest[i - 1].new : statuses()[0].new)), JSON.stringify(statuses()));
});

test('agent_changes register: only from a report built on the current desired state; links and retires apply regardless', () => {
  const w = workers();
  const dev = w.model.createAgent(w.alice(), { space: 'work', name: 'dev', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/w/dev' }).agent;
  w.changes([w.reg(), { op: 'link', agent_id: dev.id, reports_to: w.cio.id }], undefined, dev.revision - 1); // built before dev was created
  assert.equal(w.named('CIO-68'), undefined);
  assert.equal(w.model.agentRow(dev.id).reports_to, w.cio.principal_id);
  w.changes([w.reg()], undefined, null);                         // a report without a revision registers nothing
  w.changes([w.reg()], undefined, 'x');
  assert.equal(w.named('CIO-68'), undefined);
  w.changes([w.reg()]);
  assert.ok(w.named('CIO-68'));
  // the report's own session record bumps the revision; its register still counts as current
  const w2 = workers();
  w2.report({ instances: [w2.inst(), w2.worker()], sessions: [{ agent_id: w2.cio.id, session_id: 'S1' }], agent_changes: [w2.reg()], revision: w2.revision() });
  assert.ok(w2.named('CIO-68'));
});

test('agent_changes register: two agents with no session in one folder both register, once each, across the desired race', () => {
  const w = workers();
  const quiet = (pane, o = {}) => w.worker({ id: pane, workspace_label: 'notes', cwd: '/home/alice/notes', name: null, session_id: null, ...o });
  const item = (pane) => w.reg({ instance_id: pane, name: 'notes', cwd: '/home/alice/notes', workspace_label: 'notes', session_id: null, reports_to: null });
  const stale = w.revision();
  w.changes([item('w2:p1'), item('w2:p2')], [w.inst(), quiet('w2:p1'), quiet('w2:p2')]);
  const [a, b] = [w.named('notes'), w.named('notes-2')];
  assert.deepEqual([a.cwd, a.session_id, b.cwd, b.session_id], ['/home/alice/notes', null, '/home/alice/notes', null]);
  const live = w.live().length;
  // resent in a report the node built before it received a and b (their panes unbound again), then after
  w.changes([item('w2:p1'), item('w2:p2')], [w.inst(), quiet('w2:p1'), quiet('w2:p2')], stale);
  w.changes([item('w2:p1'), item('w2:p2')], [w.inst(), quiet('w2:p1', { agent_id: a.id }), quiet('w2:p2', { agent_id: b.id })]);
  assert.equal(w.live().length, live);
  // a third one started there later is a third agent
  w.changes([item('w2:p3')], [w.inst(), quiet('w2:p1', { agent_id: a.id }), quiet('w2:p2', { agent_id: b.id }), quiet('w2:p3')]);
  assert.equal(w.named('notes-3').cwd, '/home/alice/notes');
});

test('agent_changes register without a manager: into an accepted space where the node already runs an agent; adopted by node, reason seen', () => {
  const w = workers();
  const seq = w.seq();
  const item = w.reg({ instance_id: 'w2:p1', name: 'notes', cwd: '/home/alice/notes', workspace_label: 'notes', session_id: 'S2', reports_to: null });
  const pane = w.worker({ id: 'w2:p1', workspace_label: 'notes', cwd: '/home/alice/notes', name: null, session_id: 'S2' });
  w.changes([{ ...item, space: 'personal' }], [w.inst(), pane]);   // personal: not accepted by this node
  assert.equal(w.named('notes'), undefined);
  w.hello(w.office.id, { accepted_spaces: ['work', 'personal'] });
  w.changes([{ ...item, space: 'personal' }], [w.inst(), pane]);   // accepted, but no agent of the node is in personal
  assert.equal(w.named('notes'), undefined);
  w.changes([item], [w.inst(), pane]);
  const a = w.named('notes');
  assert.deepEqual([a.space_id, a.node_id, a.kind, a.profile, a.cwd, a.workspace_label, a.session_id, a.reports_to, a.relaunch_on_exit],
    [w.space.work, w.office.id, 'omp', 'omp', '/home/alice/notes', 'notes', 'S2', null, 0]);
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'adopted' || e.type === 'reports_to_changed').map((e) => [e.type, e.data.instance_id, e.data.by, e.data.reason]),
    [['adopted', 'w2:p1', 'node', 'seen']]);
  assert.deepEqual(w.model.desiredFor(w.office.id).bindings[a.id], { instance_id: 'w2:p1', uid: 't1' });
});

test('agent_changes register: two agents in one worktree (two sessions) become name and name-2; resent after the desired race, nothing new', () => {
  const w = workers();
  const second = (o = {}) => w.worker({ id: 'w8:p2', name: null, session_id: 'S9', ...o });
  const unbound = [w.inst(), w.worker(), second()];
  w.changes([w.reg(), w.reg({ instance_id: 'w8:p2', session_id: 'S9' })], unbound);
  const [a, b] = [w.named('CIO-68'), w.named('CIO-68-2')];
  assert.deepEqual([a.session_id, a.cwd, b.session_id, b.cwd], ['S8', '/w/a', 'S9', '/w/a']);
  assert.deepEqual(w.db.prepare("SELECT id, agent_id FROM instances WHERE id LIKE 'w8:%' ORDER BY id").all(),
    [{ id: 'w8:p1', agent_id: a.id }, { id: 'w8:p2', agent_id: b.id }]);
  const live = w.live().length;
  w.changes([w.reg(), w.reg({ instance_id: 'w8:p2', session_id: 'S9' })], unbound); // the node had not seen the bindings yet
  w.changes([w.reg({ instance_id: 'w8:p2', session_id: 'S9' })], [w.inst(), w.worker({ agent_id: a.id }), second()]);
  assert.equal(w.live().length, live);
  // the same session in another pane of this node is the same agent: an agent moved, not a new one
  w.changes([w.reg({ instance_id: 'w8:p3', session_id: 'S9' })], [w.inst(), w.worker({ id: 'w8:p3', session_id: 'S9' })]);
  assert.equal(w.live().length, live);
});

test('agent_changes register: name, then the first free name-2, name-3 among live agents of the space', () => {
  const w = workers();
  w.model.createAgent(w.alice(), { space: 'work', name: 'CIO-68', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/x' });
  w.model.createAgent(w.alice(), { space: 'work', name: 'CIO-68-2', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/y' });
  const old = w.model.createAgent(w.alice(), { space: 'work', name: 'CIO-68-3', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/z' }).agent;
  w.model.retireAgent(w.alice(), old.id);                           // retired names are free
  w.model.createAgent(w.alice(), { space: 'personal', name: 'CIO-68-3', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/p' }); // other space
  w.changes([w.reg()]);
  assert.deepEqual(w.live().filter((a) => a.space_id === w.space.work && a.name.startsWith('CIO-68')).map((a) => [a.name, a.node_id]),
    [['CIO-68', w.laptop.id], ['CIO-68-2', w.laptop.id], ['CIO-68-3', w.office.id]]);
});

test('agent_changes register: dropped for an unaccepted space, unknown profile, foreign or retired manager, kind mismatch, bad pane or cwd', () => {
  const w = workers();
  const pcio = w.model.createAgent(w.alice(), { space: 'personal', name: 'PCIO', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/p' }).agent;
  const remote = w.model.createAgent(w.alice(), { space: 'work', name: 'remote', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/r' }).agent;
  const gone = w.model.createAgent(w.alice(), { space: 'work', name: 'gone', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/g' }).agent;
  w.model.retireAgent(w.alice(), gone.id);
  const live = w.live().length;
  for (const item of [
    w.reg({ space: 'personal', reports_to: pcio.id }),   // personal is not in the node's accepted spaces
    w.reg({ space: 'nowhere' }),
    w.reg({ profile: 'cl' }),                            // not a profile the node reported
    w.reg({ reports_to: remote.id }),                    // manager on another node
    w.reg({ reports_to: gone.id }),                      // manager retired
    w.reg({ reports_to: pcio.id }),                      // manager in another space
    w.reg({ reports_to: 'nobody' }),
    w.reg({ kind: 'claude' }),                           // the pane runs omp
    w.reg({ instance_id: 'w9:p9' }),                         // no such pane
    w.reg({ cwd: 'relative/path' }),
    w.reg({ name: '' }),
  ]) w.changes([item]);
  w.changes([w.reg()], [w.inst(), w.worker({ kind: null })]);   // a pane without an agent
  assert.equal(w.live().length, live);
  w.model.createAgent(w.alice(), { space: 'work', name: 'other', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/w/a' });
  w.changes([w.reg({ session_id: null })], [w.inst(), w.worker({ session_id: null })]); // no session: another omp agent in that folder is not this one
  assert.ok(w.named('CIO-68'));
  w.model.retireAgent(w.alice(), w.named('CIO-68').id);
  w.changes([w.reg({ unknown: 1, op: 'frobnicate' }), 'junk', null]);
  assert.equal(w.named('CIO-68'), undefined);
});

test('agent_changes link: only when reports_to is null, to a live agent on this node, never itself, never a loop', () => {
  const w = workers();
  const dev = w.model.createAgent(w.alice(), { space: 'personal', name: 'dev', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/w/dev' }).agent;
  const remote = w.model.createAgent(w.alice(), { space: 'work', name: 'remote', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/r' }).agent;
  const seq = w.seq();
  w.changes([{ op: 'link', agent_id: dev.id, reports_to: remote.id }, { op: 'link', agent_id: dev.id, reports_to: dev.id },
    { op: 'link', agent_id: remote.id, reports_to: w.cio.id }]);        // target elsewhere, itself, an agent not on this node
  assert.equal(w.model.agentRow(dev.id).reports_to, null);
  assert.equal(w.model.agentRow(remote.id).reports_to, null);
  w.changes([{ op: 'link', agent_id: dev.id, reports_to: w.cio.id }]);   // any space on this node
  assert.equal(w.model.agentRow(dev.id).reports_to, w.cio.principal_id);
  assert.ok(w.model.agentRow(dev.id).revision > dev.revision);
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'reports_to_changed'),
    [{ type: 'reports_to_changed', data: { old: null, new: w.cio.principal_id, by: 'node', reason: 'worktree' } }]);
  w.changes([{ op: 'link', agent_id: w.cio.id, reports_to: dev.id }]);   // CIO → dev → CIO would loop
  assert.equal(w.model.agentRow(w.cio.id).reports_to, null);
  const other = w.model.createAgent(w.alice(), { space: 'work', name: 'other', kind: 'omp', node: w.office.id, profile: 'omp', cwd: '/o' }).agent;
  w.model.updateAgent(w.alice(), dev.id, { reports_to: w.boot.principal_id });   // set by a person
  w.changes([{ op: 'link', agent_id: dev.id, reports_to: other.id }]);   // never overwritten
  assert.equal(w.model.agentRow(dev.id).reports_to, w.boot.principal_id);
  assert.equal(w.after(seq).filter((e) => e.type === 'reports_to_changed').length, 2);
});

test('agent_changes retire by the owner (a removed worktree): own live agents the node names, the cleaned path in the event; foreign and resent items change nothing', () => {
  const w = workers();
  const make = (name, cwd, node = w.office.id) => w.model.createAgent(w.alice(), { space: 'work', name, kind: 'omp', node, profile: 'omp', cwd }).agent;
  const root = make('root', '/w/a');
  const deep = make('deep', '/w/a/src/x');
  const sibling = make('sibling', '/w/ab');   // the node selects the agents in a removed worktree: this one it does not name
  const remote = make('remote', '/w/a', w.laptop.id);
  const loose = make('loose', '/w/c');
  const seq = w.seq();
  const removed = (agentId, path) => ({ op: 'retire', agent_id: agentId, cause: 'owner', reason: 'worktree_removed', path });
  w.changes([removed(root.id, '/w/a/'), removed(deep.id, '/w/a'), removed(remote.id, '/w/a'), removed(loose.id, 'relative')]);
  assert.ok(w.model.agentRow(root.id).retired_at);
  assert.ok(w.model.agentRow(deep.id).retired_at);
  assert.equal(w.model.agentRow(sibling.id).retired_at, null);
  assert.equal(w.model.agentRow(remote.id).retired_at, null);
  assert.equal(w.model.agentRow(w.cio.id).retired_at, null);
  const retired = w.after(seq).filter((e) => e.type === 'agent_retired');
  assert.deepEqual(retired.map((e) => e.data), [{ by: 'node', cause: 'owner', reason: 'worktree_removed', path: '/w/a' },
    { by: 'node', cause: 'owner', reason: 'worktree_removed', path: '/w/a' },
    { by: 'node', cause: 'owner', reason: 'worktree_removed' }]);   // a path that is not absolute is left out
  assert.deepEqual([root, deep, loose, remote].map((a) => w.model.agentRow(a.id).retired_cause), ['owner', 'owner', 'owner', null]);
  w.changes([removed(root.id, '/w/a')]);   // resent: already retired
  assert.equal(w.after(seq).filter((e) => e.type === 'agent_retired').length, 3);
  assert.deepEqual(w.model.desiredFor(w.office.id).agents.map((a) => a.name).sort(), ['CIO', 'sibling']);
});

test('agent_changes retire by the owner (closed): own live agents, with the instance in the event; resent, foreign, unknown-cause and bad-reason items change nothing', () => {
  const w = workers();
  const remote = w.model.createAgent(w.alice(), { space: 'work', name: 'remote', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/r' }).agent;
  const seq = w.seq();
  const close = (agentId, o = {}) => ({ op: 'retire', agent_id: agentId, cause: 'owner', reason: 'closed', instance_id: 'w1:p1', ...o });
  w.changes([close(remote.id), close(w.cio.id, { cause: 'deadline' }), close(w.cio.id, { cause: 'host' }), close(w.cio.id, { cause: undefined }),
    close(w.cio.id, { cause: ['owner'] }), close(w.cio.id, { reason: undefined }), close(w.cio.id, { reason: 'Closed by hand' }),
    close(w.cio.id, { reason: 'x'.repeat(33) }), close(w.cio.id, { reason: 7 }), close(w.cio.id, { reason: 'expired' })]);
  assert.equal(w.model.agentRow(w.cio.id).retired_at, null);
  assert.equal(w.model.agentRow(remote.id).retired_at, null);
  assert.equal(w.after(seq).filter((e) => e.type === 'agent_retired').length, 0);
  w.changes([close(w.cio.id)], [], 0);                                       // applies whatever desired state the report was built on
  assert.ok(w.model.agentRow(w.cio.id).retired_at);
  assert.equal(w.model.agentRow(w.cio.id).retired_cause, 'owner');
  w.changes([close(w.cio.id)], []);
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'agent_retired').map((e) => e.data), [{ by: 'node', cause: 'owner', reason: 'closed', instance_id: 'w1:p1' }]);
  assert.deepEqual(w.model.desiredFor(w.office.id).agents, []);
});

test('agent_changes retire: the instance is optional, and one that is not a non-empty string is left out of the event', () => {
  const w = workers();
  const make = (name) => w.model.createAgent(w.alice(), { space: 'work', name, kind: 'omp', node: w.office.id, profile: 'omp', cwd: `/${name}` }).agent;
  const seq = w.seq();
  w.changes([{ op: 'retire', agent_id: make('a').id, cause: 'owner', reason: 'archived' },
    { op: 'retire', agent_id: make('b').id, cause: 'owner', reason: 'closed', instance_id: '' },
    { op: 'retire', agent_id: make('c').id, cause: 'owner', reason: 'closed', instance_id: 7, path: '/w//c/' }]);
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'agent_retired').map((e) => e.data), [{ by: 'node', cause: 'owner', reason: 'archived' },
    { by: 'node', cause: 'owner', reason: 'closed' }, { by: 'node', cause: 'owner', reason: 'closed', path: '/w/c' }]);
});

test('agent_changes retire by the program (exited): own live agents not relaunched on exit, with the instance in the event; resent or other items change nothing', () => {
  const w = workers();
  const remote = w.model.createAgent(w.alice(), { space: 'work', name: 'remote', kind: 'omp', node: w.laptop.id, profile: 'omp', cwd: '/r', relaunch_on_exit: false }).agent;
  const seq = w.seq();
  const exit = (agentId, o = {}) => ({ op: 'retire', agent_id: agentId, cause: 'program', reason: 'exited', instance_id: 'w1:p1', ...o });
  w.changes([exit(remote.id), exit(w.cio.id, { instance_id: '' }), exit(w.cio.id)]);   // CIO is relaunched on exit (created by a person)
  assert.equal(w.model.agentRow(w.cio.id).retired_at, null);
  assert.equal(w.model.agentRow(remote.id).retired_at, null);
  w.model.updateAgent(w.alice(), w.cio.id, { relaunch_on_exit: false });
  w.changes([exit(w.cio.id)], [], 0);                                        // applies whatever desired state the report was built on
  assert.ok(w.model.agentRow(w.cio.id).retired_at);
  assert.equal(w.model.agentRow(w.cio.id).retired_cause, 'program');
  w.changes([exit(w.cio.id)], []);
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'agent_retired').map((e) => e.data), [{ by: 'node', cause: 'program', reason: 'exited', instance_id: 'w1:p1' }]);
  assert.deepEqual(w.model.desiredFor(w.office.id).agents, []);
});

test('agent_changes register: a name or label longer than rostr allows is cut, and name-2 still fits in 64 characters', () => {
  const w = workers();
  const long = 'n'.repeat(70);
  const label = 'L'.repeat(80);
  const pane = (id, agentId = null) => w.worker({ id, workspace_label: label, name: null, session_id: null, agent_id: agentId });
  const item = (id) => w.reg({ instance_id: id, name: long, workspace_label: label, session_id: null, reports_to: null });
  w.changes([item('w8:p1'), item('w8:p2')], [w.inst(), pane('w8:p1'), pane('w8:p2')]);
  const [a, b] = w.live().filter((x) => x.name.startsWith('n'));
  assert.deepEqual([a.name, b.name], ['n'.repeat(64), `${'n'.repeat(62)}-2`]);
  assert.deepEqual([a.workspace_label, b.workspace_label], ['L'.repeat(64), 'L'.repeat(64)]);
  assert.deepEqual(w.model.desiredFor(w.office.id).bindings[b.id], { instance_id: 'w8:p2', uid: 't1' });
  const live = w.live().length;
  w.changes([item('w8:p1'), item('w8:p2')], [w.inst(), pane('w8:p1', a.id), pane('w8:p2', b.id)]);   // the node's next pass: nothing left to register
  assert.equal(w.live().length, live);
});

test('agent_changes register: the folder is stored canonical, an unsafe session is not recorded, a wrong-typed field drops its item only', () => {
  const w = workers();
  w.changes([w.reg({ space: {} }), w.reg({ name: 7 }), w.reg({ cwd: '/w//a/', session_id: '--resume-all' })],
    [w.inst({ status: 'idle' }), w.worker({ session_id: '--resume-all' })]);
  const a = w.named('CIO-68');
  assert.deepEqual([a.cwd, a.session_id], ['/w/a', null]);
  assert.equal(w.model.getAgent(w.alice(), w.cio.id).agent.status, 'idle');   // the rest of the report applied
  const make = (name, cwd) => w.model.createAgent(w.alice(), { space: 'work', name, kind: 'omp', node: w.office.id, profile: 'omp', cwd }).agent;
  const deep = make('deep', '/w/b/src');
  const seq = w.seq();
  w.changes([{ op: 'retire', agent_id: deep.id, cause: 'owner', reason: 'worktree_removed', path: '/w//b/./' }]);   // a worktree path is stored in the same spelling
  assert.ok(w.model.agentRow(deep.id).retired_at);
  assert.equal(w.after(seq).find((e) => e.type === 'agent_retired').data.path, '/w/b');
});

// A node whose host describes its own agents and keeps a record of what ended (a T3 Code environment), with one
// thread it shows that no agent is bound to.
const T3 = { type: 't3code', id: 'env-1', can: [], describes: 'host', durable: true, reads: ['model'] };
function threads() {
  const w = world();
  w.hello(w.laptop.id, { host: T3, channel_types: ['t3-thread'], profiles: [], accepted_spaces: ['work', 'personal'] });
  w.thread = (o = {}) => ({ id: 'thread-1', uid: null, workspace_label: 'app', cwd: '/home/alice/app', kind: 'codex', name: 'Fix the build',
    profile: 'codex-work', status: 'idle', session_id: 'thread-1', agent_id: null, ...o });
  w.reg = (o = {}) => ({ op: 'register', instance_id: 'thread-1', name: 'Fix the build', space: 'work', kind: 'codex', cwd: '/home/alice/app',
    profile: 'codex-work', workspace_label: 'app', session_id: 'thread-1', reports_to: null, ...o });
  w.revision = () => w.model.desiredFor(w.laptop.id).revision;
  w.send = (o = {}) => w.model.applyReport(w.laptop.id, { instances: [w.thread()], conflicts: [], channels: [], sessions: [], results: [], revision: w.revision(), ...o });
  w.agents = () => w.db.prepare('SELECT * FROM agents WHERE node_id = ? ORDER BY created_at, id').all(w.laptop.id);
  w.grant = () => w.model.issueGrant(w.alice(), { subject_type: 'principal', subject: { principal: w.laptop.id }, role: 'operator', object_type: 'space', object: { space: 'work' } }).grant;
  return w;
}

test('moving back to an existing pane holds the old thread for rollback without registering a duplicate', () => {
  const w = threads();
  w.grant();
  w.hello();
  const ch = w.buzz();
  const pane = w.inst({ session_id: 'native', status: 'idle' });
  w.report({ instances: [pane], channels: [w.chan(), w.att(ch.id, 'attached', { display: { text: 'old bridge' } })] });
  w.send();
  const move = (node, instance_id, expect_cwd, profile) => w.model.rebindAgent(w.alice(), w.cio.id,
    { node, instance_id, expect_cwd, profile, takeover_registered: true, relaunch_on_exit: true }).agent;
  const there = move(w.laptop.id, 'thread-1', '/home/alice/app');
  assert.deepEqual([there.id, there.session_id, there.current_session], [w.cio.id, 'thread-1', 'thread-1']);
  assert.deepEqual(there.channels.map((c) => [c.type, c.state, c.display]), [['buzz', 'pending', null]]);
  const left = w.model.desiredFor(w.office.id);
  assert.deepEqual(left.released, { 'w1:p1': 't1' });
  assert.ok(left.revision > w.cio.revision);
  const reg = { op: 'register', instance_id: pane.id, space: 'work', name: 'CIO', kind: 'omp', profile: 'omp', cwd: pane.cwd, session_id: pane.session_id };
  w.model.issueGrant(w.alice(), { subject_type: 'principal', subject: { principal: w.office.id }, role: 'operator', object_type: 'space', object: { space: 'work' } });
  w.report({ revision: left.revision, instances: [{ ...pane, agent_id: null }], channels: [], agent_changes: [reg] });
  assert.deepEqual(w.model.desiredFor(w.office.id).agents, []);
  const back = move(w.office.id, pane.id, pane.cwd, 'omp');
  assert.deepEqual([back.id, back.node_id, back.kind, back.session_id], [w.cio.id, w.office.id, 'omp', 'native']);
  assert.deepEqual(w.model.desiredFor(w.office.id).bindings, { [w.cio.id]: { instance_id: pane.id, uid: pane.uid } });
  assert.deepEqual(w.model.desiredFor(w.laptop.id).released, { 'thread-1': null });
  w.send({ agent_changes: [w.reg()] });
  assert.deepEqual(w.agents(), []);
  assert.equal(w.model.getNode(w.alice(), w.laptop.id).node.untracked[0].instance_id, 'thread-1');
  assert.equal(move(w.laptop.id, 'thread-1', '/home/alice/app').id, w.cio.id);
  assert.equal(w.model.desiredFor(w.laptop.id).released, undefined);
});

test('guarded moves require a report on this connection and never replace a manual or temporarily unbound agent', () => {
  const w = threads();
  const params = { node: w.laptop.id, instance_id: 'thread-1', takeover_registered: true, expect_cwd: '/home/alice/app' };
  const move = () => w.model.rebindAgent(w.alice(), w.cio.id, params);
  w.send();
  w.hello(w.laptop.id, { host: T3 });
  assert.equal(codeOf(move), 'conflict', 'a new hello is not evidence the old instance is still there');
  w.send();
  const revision = w.revision();
  const a = w.model.adoptAgent(w.alice(), { node: w.laptop.id, instance_id: 'thread-1', space: 'work' }).agent;
  w.model.updateAgent(w.alice(), a.id, { relaunch_on_exit: false });
  assert.equal(codeOf(move), 'conflict', 'opting out of relaunch does not make an adoption automatic');
  w.send({ revision });
  assert.equal(codeOf(move), 'conflict', 'a stale report cannot free an assigned session');
  assert.equal(w.model.agentRow(a.id).retired_at, null);
  assert.equal(w.model.agentRow(w.cio.id).node_id, w.office.id);
});

test('a delayed same-node report cannot revert a move, replace the address, or retire the survivor', () => {
  const w = threads();
  const a = w.cio.id;
  const first = w.thread({ agent_id: a });
  const other = w.thread({ id: 'thread-2', name: 'Second', session_id: 'thread-2' });
  const channel = (id) => ({ source: 'observed', type: 't3-thread', agent_id: a, config: { thread_id: id } });
  const move = (id) => w.model.rebindAgent(w.alice(), a, { node: w.laptop.id, instance_id: id, relaunch_on_exit: true });
  w.send();
  move(first.id);
  const before = { revision: w.revision(), instances: [first, other], channels: [channel(first.id)] };
  w.send(before);
  move(other.id);
  const latest = { instances: [{ ...first, agent_id: null }, { ...other, agent_id: a }], channels: [channel(other.id)] };
  w.send(latest);
  w.send({ ...before, sessions: [{ agent_id: a, session_id: first.id }],
    agent_changes: [{ op: 'describe', agent_id: a, name: 'Old title' }, { op: 'retire', cause: 'owner', reason: 'closed', agent_id: a, instance_id: first.id }] });
  assert.deepEqual(w.model.desiredFor(w.laptop.id).bindings, { [a]: { instance_id: other.id } });
  const current = w.model.getAgent(w.alice(), a).agent;
  assert.deepEqual([current.session_id, current.name, current.retired_at], [other.id, 'Second', null]);
  assert.deepEqual(current.channels.map((c) => [c.config.thread_id, c.state]), [['thread-2', 'ok']]);
  w.send({ ...latest, agent_changes: [{ op: 'retire', cause: 'owner', reason: 'settled', agent_id: a, instance_id: other.id }] });
  assert.equal(w.model.agentRow(a).retired_at, null);
});

test('hello: the host a node serves is shown on the node; one that says none, or nonsense, has none', () => {
  const w = threads();
  assert.deepEqual(w.model.getNode(w.alice(), w.laptop.id).node.host, T3);
  assert.deepEqual(w.model.getNode(w.alice(), w.laptop.id).node.channel_types, ['t3-thread']);
  assert.equal(w.model.getNode(w.alice(), w.office.id).node.host, null); // never connected
  w.hello(w.office.id, { host: { type: 'Not A Type', can: ['launch'] } });
  assert.equal(w.model.getNode(w.alice(), w.office.id).node.host, null);
  w.hello(w.office.id, { host: { type: 'herdr', id: 'x'.repeat(200), can: ['launch', 7, 'c'.repeat(40)], describes: 'whatever', durable: 'yes', reads: ['usage', null, 'r'.repeat(40)], extra: 1 } });
  assert.deepEqual(w.model.getNode(w.alice(), w.office.id).node.host, { type: 'herdr', id: null, can: ['launch'], describes: 'rostr', durable: false, reads: ['usage'] });
  w.hello(w.office.id, { host: { type: 'herdr', id: 'default', can: 'launch' } }); // says nothing of what rostr reads there: nothing
  assert.deepEqual(w.model.getNode(w.alice(), w.office.id).node.host, { type: 'herdr', id: 'default', can: [], describes: 'rostr', durable: false, reads: [] });
});

test('register where a space operator consented: an agent an operator placed is live there on the node, or the node holds operator on the space', () => {
  const w = threads();
  w.send({ agent_changes: [w.reg()] });
  assert.deepEqual(w.agents(), []); // accepted, but nobody said this node may fill the space
  const seq = w.seq();
  const grant = w.grant();
  w.send({ agent_changes: [w.reg({ space: 'personal' })] });
  assert.deepEqual(w.agents(), []); // the grant is for work
  w.send({ agent_changes: [w.reg()] });
  const [a] = w.agents();
  assert.deepEqual([a.space_id, a.name, a.kind, a.profile, a.cwd, a.workspace_label, a.session_id, a.relaunch_on_exit],
    [w.space.work, 'Fix the build', 'codex', 'codex-work', '/home/alice/app', 'app', 'thread-1', 0]);
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'adopted').map((e) => [e.data.instance_id, e.data.by, e.data.reason]), [['thread-1', 'node', 'seen']]);
  assert.deepEqual(w.model.desiredFor(w.laptop.id).bindings, { [a.id]: { instance_id: 'thread-1' } });
  // the grant gone, the agent it placed still vouches for the space, as on any node
  w.model.revokeGrant(w.alice(), grant.id);
  const second = w.thread({ id: 'thread-2', name: 'Another', session_id: 'thread-2' });
  w.send({ instances: [w.thread({ agent_id: a.id }), second], agent_changes: [w.reg({ instance_id: 'thread-2', name: 'Another', session_id: 'thread-2' })] });
  assert.deepEqual(w.agents().map((x) => x.name), ['Fix the build', 'Another']);
});

test('register on a host that launches nothing and names its own agents: no profile of the node, any kind, and a name as it is, shared or not', () => {
  const w = threads();
  w.grant();
  const twin = (n) => w.thread({ id: `thread-${n}`, name: 'New thread', kind: 'gemini', profile: 'gemini-work', session_id: `thread-${n}` });
  const item = (n) => w.reg({ instance_id: `thread-${n}`, name: 'New thread', kind: 'gemini', profile: 'gemini-work', session_id: `thread-${n}` });
  w.send({ instances: [twin(1), twin(2)], agent_changes: [item(1), item(2)] });
  assert.deepEqual(w.agents().map((a) => [a.name, a.kind, a.profile]), [['New thread', 'gemini', 'gemini-work'], ['New thread', 'gemini', 'gemini-work']]);
  // the same items from a host that launches (herdr): a profile this node has and a kind rostr can resume, or nothing
  const h = workers();
  h.changes([h.reg({ kind: 'gemini', profile: 'omp' })], [h.inst(), h.worker({ kind: 'gemini' })]);
  h.changes([h.reg({ profile: 'gemini-work' })]);
  assert.equal(h.live().length, 1);
  // and a profile the host does not say is no agent there either
  w.send({ instances: [w.thread({ id: 'thread-3', profile: null })], agent_changes: [w.reg({ instance_id: 'thread-3', profile: null, session_id: 'thread-3' })] });
  assert.equal(w.agents().length, 2);
});

test('describe: on a host that describes its agents, an agent follows its instance; agent_changed by the node, once', () => {
  const w = threads();
  w.grant();
  w.send({ agent_changes: [w.reg({ name: 'New thread' })] });
  const [a] = w.agents();
  const bound = (o = {}) => w.thread({ agent_id: a.id, ...o });
  const seq = w.seq(), revision = w.revision();
  const now = { op: 'describe', agent_id: a.id, name: `  Fix the build ${'!'.repeat(80)}`, kind: 'claude', cwd: '/home/alice/app/.worktrees//fix/', profile: 'claude-work', workspace_label: 'app 2' };
  w.send({ instances: [bound()], agent_changes: [now] });
  const after = w.model.agentRow(a.id);
  assert.deepEqual([after.name, after.kind, after.cwd, after.profile, after.workspace_label],
    [`Fix the build ${'!'.repeat(50)}`, 'claude', '/home/alice/app/.worktrees/fix', 'claude-work', 'app 2']);
  assert.ok(w.revision() > revision); // the node gets it back and stops saying so
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'agent_changed').map((e) => e.data), [{ by: 'node', changes: {
    name: { old: 'New thread', new: after.name }, kind: { old: 'codex', new: 'claude' }, cwd: { old: '/home/alice/app', new: after.cwd },
    profile: { old: 'codex-work', new: 'claude-work' }, workspace_label: { old: 'app', new: 'app 2' } } }]);
  const again = w.seq();
  w.send({ instances: [bound()], agent_changes: [now, { op: 'describe', agent_id: a.id, name: after.name }] });
  assert.deepEqual(w.after(again).filter((e) => e.type === 'agent_changed'), []); // resent before the node saw the result: nothing new
  w.send({ instances: [bound()], agent_changes: [{ op: 'describe', agent_id: a.id, workspace_label: 'app 3' }] });
  assert.deepEqual(w.after(again).filter((e) => e.type === 'agent_changed').map((e) => e.data.changes), [{ workspace_label: { old: 'app 2', new: 'app 3' } }]);
});

test('describe: an item with a field that cannot be kept, for an agent that is not this node\'s, or from a host rostr names agents on, changes nothing', () => {
  const w = threads();
  w.grant();
  w.send({ agent_changes: [w.reg()] });
  const [a] = w.agents();
  const before = w.model.agentRow(a.id), seq = w.seq();
  const describe = (o) => w.send({ instances: [w.thread({ agent_id: a.id })], agent_changes: [{ op: 'describe', agent_id: a.id, ...o }] });
  for (const bad of [{ name: '   ' }, { name: 7 }, { kind: 'Not A Kind' }, { cwd: 'relative/path' }, { cwd: `/${'x'.repeat(5000)}` }, { profile: '' }, { workspace_label: '' },
    { name: 'fine', kind: null }]) describe(bad);
  w.send({ instances: [w.thread({ agent_id: a.id })], agent_changes: [{ op: 'describe', agent_id: w.cio.id, name: 'taken over' }, { op: 'describe', agent_id: 'nobody', name: 'x' }, { op: 'describe', name: 'x' }] });
  assert.deepEqual(w.model.agentRow(a.id), before);
  assert.equal(w.model.agentRow(w.cio.id).name, 'CIO');
  // herdr: rostr names the pane's agent, a pane never renames the agent
  w.hello(w.office.id, { host: { type: 'herdr', id: 'default', can: ['launch', 'rename'], describes: 'rostr', durable: false } });
  w.report({ agent_changes: [{ op: 'describe', agent_id: w.cio.id, name: 'renamed in its pane' }] });
  assert.equal(w.model.agentRow(w.cio.id).name, 'CIO');
  assert.deepEqual(w.after(seq).filter((e) => e.type === 'agent_changed'), []);
});

test('restore: on a host that keeps a record, an instance back with the session of an agent the host ended brings that agent back, same id', () => {
  const w = threads();
  w.grant();
  w.send({ agent_changes: [w.reg()] });
  const [a] = w.agents();
  w.model.updateAgent(w.alice(), a.id, { notes: 'the one with the flaky test', tags: ['build'] });
  w.send({ instances: [], agent_changes: [{ op: 'retire', agent_id: a.id, cause: 'owner', reason: 'settled', instance_id: 'thread-1' }] });
  const retired = w.model.agentRow(a.id);
  assert.deepEqual([!!retired.retired_at, retired.retired_cause], [true, 'owner']);
  assert.deepEqual(w.model.desiredFor(w.laptop.id).agents, []);
  // the thread is reopened: the node sees an untracked instance and registers it, as it would any
  const seq = w.seq(), revision = w.revision();
  w.send({ agent_changes: [w.reg({ name: 'Fix the build, again' })] });
  const back = w.model.agentRow(a.id);
  assert.deepEqual([back.retired_at, back.retired_cause, back.notes, back.tags, back.name], [null, null, 'the one with the flaky test', '["build"]', 'Fix the build']);
  assert.equal(w.agents().length, 1); // no second agent
  assert.ok(w.revision() > revision);
  assert.deepEqual(w.model.desiredFor(w.laptop.id).bindings, { [a.id]: { instance_id: 'thread-1' } });
  const [restored] = w.after(seq).filter((e) => e.type === 'agent_restored');
  assert.deepEqual([restored.data.instance_id, restored.data.by, restored.data.agent.id, restored.data.agent.name], ['thread-1', 'node', a.id, 'Fix the build']);
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.status, 'idle');
  // and, as for any agent that gains its instance, the status it comes back with: its new start in the log
  const logged = (type) => w.db.prepare('SELECT seq, data FROM events WHERE seq > ? AND type = ? AND agent_id = ? ORDER BY seq').all(seq, type, a.id)
    .map((e) => ({ seq: e.seq, data: JSON.parse(e.data) }));
  assert.deepEqual(logged('status_changed').map((e) => [e.data, e.seq > logged('agent_restored')[0].seq]), [[{ old: 'missing', new: 'idle', instance_id: 'thread-1' }, true]]);
  // the node's next report shows the binding it was sent: nothing new; a change after that continues from there
  w.send({ instances: [w.thread({ agent_id: a.id })] });
  assert.equal(logged('status_changed').length, 1);
  w.send({ instances: [w.thread({ status: 'working', agent_id: a.id })] });
  assert.deepEqual(logged('status_changed').map((e) => e.data).slice(1), [{ old: 'idle', new: 'working', instance_id: 'thread-1' }]);
  // resent before the node saw it: bound now, so nothing more
  w.send({ instances: [w.thread()], agent_changes: [w.reg()], revision });
  assert.equal(w.after(seq).filter((e) => e.type === 'agent_restored' || e.type === 'adopted').length, 1);
});

test('restore: never an agent a person retired or one that expired, never on a host that forgets, never into a space the node gave up', () => {
  const settle = (w, id) => w.send({ instances: [], agent_changes: [{ op: 'retire', agent_id: id, cause: 'owner', reason: 'settled' }] });
  // a person retired it: the thread back is a new agent
  let w = threads();
  w.grant();
  w.send({ agent_changes: [w.reg()] });
  let [a] = w.agents();
  w.model.retireAgent(w.alice(), a.id);
  assert.equal(w.model.agentRow(a.id).retired_cause, null);
  w.send({ agent_changes: [w.reg()] });
  assert.deepEqual(w.agents().map((x) => [x.id === a.id, !!x.retired_at]), [[true, true], [false, false]]);
  // it expired
  w = threads();
  w.grant();
  w.send({ agent_changes: [w.reg()] });
  [a] = w.agents();
  const expires_at = new Date(w.clock.ms + 1000).toISOString();
  w.model.updateAgent(w.alice(), a.id, { expires_at });
  w.clock.ms += 2000;
  w.send({ instances: [w.thread({ agent_id: a.id })], results: [{ seq: 1, type: 'expired', agent_id: a.id, detail: { expires_at, instance_id: 'thread-1' } }] });
  assert.equal(w.model.agentRow(a.id).retired_cause, 'deadline');
  w.send({ agent_changes: [w.reg()] });
  assert.equal(!!w.model.agentRow(a.id).retired_at, true);
  assert.equal(w.agents().length, 2);
  // the node no longer accepts the agent's space: it stays retired, and nothing is registered where nobody consented
  w = threads();
  w.grant();
  w.send({ agent_changes: [w.reg()] });
  [a] = w.agents();
  settle(w, a.id);
  w.hello(w.laptop.id, { host: T3, accepted_spaces: ['personal'] });
  w.send({ agent_changes: [w.reg()] });
  assert.deepEqual(w.agents().map((x) => !!x.retired_at), [true]);
  // herdr forgets what ended: a pane with an old session is a new agent, as before
  const h = workers();
  h.changes([h.reg({ reports_to: null })]);
  const first = h.named('CIO-68');
  h.changes([{ op: 'retire', agent_id: first.id, cause: 'owner', reason: 'closed', instance_id: 'w8:p1' }], [h.inst()]);
  h.changes([h.reg({ reports_to: null })]);
  assert.notEqual(h.named('CIO-68').id, first.id);
  assert.equal(h.after(0).some((e) => e.type === 'agent_restored'), false);
});

test('channel labels: one line a plug-in gives for a channel, shown to everyone who may see the agent; settings stay with those who may contact it', () => {
  const w = world();
  w.hello();
  const ch = w.buzz();
  w.report({ channels: [{ ...w.chan(), label: 'w1:p1 · cio' }, w.att(ch.id, 'attached', { label: 'Buzz #CIO', display: { text: 'Buzz #CIO (npub1abc)' } })] });
  assert.deepEqual(w.model.contact(w.alice(), 'CIO').channels.map((c) => [c.type, c.label]), [['buzz', 'Buzz #CIO'], ['herdr-pane', 'w1:p1 · cio']]);
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const summary = w.model.getAgent(viewer.caller(), w.cio.id).agent.channels;
  assert.deepEqual(summary.map((c) => ({ ...c, id: null })), [
    { id: null, type: 'buzz', source: 'configured', label: 'Buzz #CIO', state: 'attached' },
    { id: null, type: 'herdr-pane', source: 'observed', label: 'w1:p1 · cio', state: 'ok' }]);
  assert.deepEqual(w.model.listAgents(viewer.caller()).agents.find((a) => a.id === w.cio.id).channels.map((c) => c.label), ['Buzz #CIO', 'w1:p1 · cio']);
  // a label is one short line of text, or nothing
  const labelled = (label) => { w.report({ channels: [{ ...w.chan(), label }] }); return w.model.contact(w.alice(), 'CIO', 'herdr-pane').channels[0].label; };
  assert.equal(labelled(` two\nlines\t${'x'.repeat(200)} `), `two lines ${'x'.repeat(118)}`);
  for (const none of [undefined, null, '', '   ', 7, { text: 'x' }]) assert.equal(labelled(none), null);
  // a label alone is no address change
  const seq = w.seq();
  labelled('renamed');
  assert.deepEqual(w.after(seq).map((e) => e.type), []);
});
