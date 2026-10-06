const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, T0 } = require('../fixture');
const { nodeState } = require('./agents');

const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
const iso = (ms) => new Date(ms).toISOString();

function world() {
  const w = setup();
  w.office = w.addNode('workstation', w.boot.principal_id, 'alice@workstation');
  w.laptop = w.addNode('laptop');
  w.body = (o = {}) => ({ space: 'work', name: 'CIO', kind: 'omp', node: w.office, profile: 'omp', cwd: '/home/alice/agents/CIO', ...o });
  w.create = (o) => w.model.createAgent(w.alice(), w.body(o)).agent;
  w.events = (type) => w.db.prepare('SELECT * FROM events WHERE type = ? ORDER BY seq').all(type);
  return w;
}

test('create: defaults, JSON booleans, revision, agent principal, agent_created event', () => {
  const w = world();
  const a = w.create({ tags: ['ops'] });
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.equal(a.space_slug, 'work');
  assert.equal(a.launcher, 'herdr');
  assert.equal(a.workspace_label, null);
  assert.equal(a.session_id, null);
  assert.equal(a.enabled, true);
  assert.equal(a.resume, true);
  assert.equal(a.relaunch_on_exit, true);
  assert.deepEqual(a.tags, ['ops']);
  assert.equal(a.revision, 1);
  assert.equal(a.principal_id, a.id);
  assert.equal(a.status, 'node_offline');
  assert.equal(w.db.prepare('SELECT type FROM principals WHERE id = ?').get(a.id).type, 'agent');
  const [ev] = w.events('agent_created');
  assert.equal(ev.agent_id, a.id);
  assert.equal(ev.node_id, w.office);
  assert.equal(JSON.parse(ev.data).agent.name, 'CIO');
});

test('create: validation errors', () => {
  const w = world();
  const c = (o) => codeOf(() => w.model.createAgent(w.alice(), w.body(o)));
  assert.equal(c({ name: undefined }), 'bad_request');
  assert.equal(c({ name: 'x'.repeat(65) }), 'bad_request');
  assert.equal(c({ kind: 'gemini' }), 'invalid');
  assert.equal(c({ cwd: 'relative/path' }), 'bad_request');
  assert.equal(c({ enabled: 'yes' }), 'bad_request');
  assert.equal(c({ space: 'nowhere' }), 'not_found');
  assert.equal(c({ node: 'nope' }), 'not_found');
  assert.equal(c({ colour: 'red' }), 'bad_request');
  assert.equal(w.events('agent_created').length, 0);
});

test('placement: operator on the space AND (node owner or operator on the node)', () => {
  const w = world();
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(codeOf(() => w.model.createAgent(viewer.caller(), w.body())), 'forbidden');
  const op = w.person('op', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(codeOf(() => w.model.createAgent(op.caller(), w.body())), 'forbidden');
  w.model.issueGrant(w.alice(), { subject_type: 'principal', subject: { principal: op.id }, role: 'operator', object_type: 'node', object: { node: w.office } });
  assert.equal(w.model.createAgent(op.caller(), w.body()).agent.node_id, w.office);
  const ownNode = w.addNode('op-box', op.id);
  assert.equal(w.model.createAgent(op.caller(), w.body({ node: ownNode })).agent.node_id, ownNode);
});

test('list: only agents the caller may see, with filters', () => {
  const w = world();
  const cio = w.create({ tags: ['marketing'] });
  w.create({ name: 'rover-nav', space: 'personal', node: w.laptop });
  w.create({ name: 'off', enabled: false });
  const all = w.model.listAgents(w.alice()).agents;
  assert.deepEqual(all.map((a) => a.name), ['CIO', 'off', 'rover-nav']);
  assert.deepEqual(w.model.listAgents(w.alice(), { space: 'personal' }).agents.map((a) => a.name), ['rover-nav']);
  assert.deepEqual(w.model.listAgents(w.alice(), { node: 'laptop' }).agents.map((a) => a.name), ['rover-nav']);
  assert.deepEqual(w.model.listAgents(w.alice(), { tag: 'marketing' }).agents.map((a) => a.id), [cio.id]);
  assert.deepEqual(w.model.listAgents(w.alice(), { name: 'off' }).agents.map((a) => a.enabled), [false]);
  const laura = w.person('laura', [{ role: 'viewer', object_type: 'tag', object: { space: 'work', tag: 'marketing' } }]);
  assert.deepEqual(w.model.listAgents(laura.caller()).agents.map((a) => a.name), ['CIO']);
  assert.deepEqual(w.model.listSpaces(laura.caller()).spaces.map((s) => s.slug), ['work']);
  assert.deepEqual(w.model.listAgents(w.person('nobody').caller()).agents, []);
});

test('refs: id, unique visible name, ambiguous → candidates, unknown and invisible → not_found', () => {
  const w = world();
  const a = w.create();
  assert.equal(w.model.resolveRef(w.alice(), a.id).id, a.id);
  assert.equal(w.model.resolveRef(w.alice(), 'CIO').id, a.id);
  const b = w.create({ space: 'personal', node: w.laptop });
  let err;
  try { w.model.resolveRef(w.alice(), 'CIO'); } catch (e) { err = e; }
  assert.equal(err.code, 'ambiguous');
  assert.deepEqual(err.extra.candidates, [
    { id: a.id, name: 'CIO', space: 'work', node: 'workstation' },
    { id: b.id, name: 'CIO', space: 'personal', node: 'laptop' },
  ]);
  const p = w.person('p', [{ role: 'viewer', object_type: 'space', object: { space: 'personal' } }]);
  assert.equal(w.model.resolveRef(p.caller(), 'CIO').id, b.id);           // only one visible to p
  assert.equal(codeOf(() => w.model.resolveRef(p.caller(), a.id)), 'not_found');
  assert.equal(codeOf(() => w.model.resolveRef(w.alice(), 'nobody')), 'not_found');
});

test('patch: bumps revision, writes agent_changed with old → new; no-op changes nothing', () => {
  const w = world();
  const a = w.create();
  const b = w.model.updateAgent(w.alice(), a.id, { enabled: false, tags: ['x'] }).agent;
  assert.ok(b.revision > a.revision);
  assert.equal(b.enabled, false);
  assert.equal(b.status, 'node_offline');
  const ev = w.events('agent_changed')[0];
  assert.deepEqual(JSON.parse(ev.data).changes, { enabled: { old: 1, new: 0 }, tags: { old: [], new: ['x'] } });
  const c = w.model.updateAgent(w.alice(), a.id, { enabled: false }).agent;
  assert.equal(c.revision, b.revision);
  assert.equal(w.events('agent_changed').length, 1);
  assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { session_id: 'S' })), 'no error'); // echoed read-only keys are ignored
});

test('patch: moving to another node needs placement there; the event names both nodes', () => {
  const w = world();
  const a = w.create();
  const op = w.person('op', [{ role: 'operator', object_type: 'space', object: { space: 'work' } },
    { role: 'operator', object_type: 'node', object: { node: w.office } }]);
  assert.equal(codeOf(() => w.model.updateAgent(op.caller(), a.id, { node: w.laptop })), 'forbidden');
  const moved = w.model.updateAgent(w.alice(), a.id, { node: w.laptop }).agent;
  assert.equal(moved.node_id, w.laptop);
  const ev = w.events('agent_changed')[0];
  assert.equal(ev.node_id, w.laptop);
  assert.deepEqual(JSON.parse(ev.data).changes.node_id, { old: w.office, new: w.laptop });
});

test('put replaces: optional fields fall back to defaults; required fields are required', () => {
  const w = world();
  const a = w.create({ tags: ['x'], notes: 'n', workspace_label: 'cio' });
  assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { name: 'CIO' }, { replace: true })), 'bad_request');
  const b = w.model.updateAgent(w.alice(), a.id, w.body(), { replace: true }).agent;
  assert.deepEqual(b.tags, []);
  assert.equal(b.notes, '');
  assert.equal(b.workspace_label, null);
});

test('retire: status retired, hidden from list and name refs, still by id; twice is a conflict', () => {
  const w = world();
  const a = w.create();
  const r = w.model.retireAgent(w.alice(), 'CIO').agent;
  assert.equal(r.status, 'retired');
  assert.ok(r.revision > a.revision);
  assert.deepEqual(w.model.listAgents(w.alice()).agents, []);
  assert.deepEqual(w.model.listAgents(w.alice(), { status: 'retired' }).agents.map((x) => x.id), [a.id]);
  assert.equal(codeOf(() => w.model.resolveRef(w.alice(), 'CIO')), 'not_found');
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.status, 'retired');
  assert.equal(codeOf(() => w.model.retireAgent(w.alice(), a.id)), 'conflict');
  assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { notes: 'x' })), 'conflict');
  assert.equal(w.events('agent_retired').length, 1);
});

test('status: node_offline, missing, disabled, the bound instance status', () => {
  const w = world();
  const a = w.create();
  const off = w.create({ name: 'off', enabled: false });
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.status, 'node_offline');
  w.db.prepare('UPDATE nodes SET connected = 1, last_seen_at = ? WHERE id = ?').run(iso(T0), w.office);
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.node_state, 'online');
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.status, 'missing');
  assert.equal(w.model.getAgent(w.alice(), off.id).agent.status, 'disabled');
  w.db.prepare(`INSERT INTO instances (node_id, pane_id, address, kind, status, agent_id, observed_at) VALUES (?, 'w1:p1', '{}', 'omp', 'working', ?, ?)`)
    .run(w.office, a.id, iso(T0));
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.status, 'working');
});

test('nodeState thresholds', () => {
  assert.equal(nodeState({ connected: 1, last_seen_at: iso(T0 - 89_000) }, T0), 'online');
  assert.equal(nodeState({ connected: 0, last_seen_at: iso(T0 - 1_000) }, T0), 'stale');
  assert.equal(nodeState({ connected: 1, last_seen_at: iso(T0 - 91_000) }, T0), 'stale');
  assert.equal(nodeState({ connected: 1, last_seen_at: iso(T0 - 601_000) }, T0), 'offline');
  assert.equal(nodeState({ connected: 0, last_seen_at: null }, T0), 'offline');
});

test('adopt: record built from an untracked instance, which becomes bound', () => {
  const w = world();
  w.db.prepare(`INSERT INTO instances (node_id, pane_id, address, workspace_label, cwd, kind, herdr_name, status, session_id, observed_at)
    VALUES (?, 'w3:p1', '{}', 'ops', '/home/alice/ops', 'claude', NULL, 'idle', 'S7', ?)`).run(w.office, iso(T0));
  const body = { node: w.office, pane_id: 'w3:p1', space: 'personal', name: 'ops', profile: 'cl' };
  const a = w.model.adoptAgent(w.alice(), body).agent;
  assert.equal(a.kind, 'claude');
  assert.equal(a.cwd, '/home/alice/ops');
  assert.equal(a.workspace_label, 'ops');
  assert.equal(a.session_id, 'S7');
  assert.equal(a.profile, 'cl');
  assert.equal(w.db.prepare("SELECT agent_id FROM instances WHERE pane_id = 'w3:p1'").get().agent_id, a.id);
  assert.equal(JSON.parse(w.events('adopted')[0].data).pane_id, 'w3:p1');
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), body)), 'conflict');
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { ...body, pane_id: 'w9:p9' })), 'not_found');
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { ...body, profile: undefined })), 'bad_request');
});

test('configured channels: config is opaque; only type, JSON object, 16 KB and ord are checked', () => {
  const w = world();
  w.create();
  const buzz = { identity: 'CIO', npub: 'npub1abc', relay: 'wss://buzz.example', channel: 'c1' };
  const { channel } = w.model.addChannel(w.alice(), 'CIO', { type: 'buzz', config: buzz });
  assert.deepEqual(channel, { id: channel.id, type: 'buzz', source: 'configured', config: buzz, display: null, state: 'pending',
    verified_at: null, changed_at: new Date(T0).toISOString() });
  // Any type a node may have a plug-in for, any object: the server never looks inside.
  const odd = { anything: { nested: [1, 'two', null] }, relay: 'not even a url' };
  assert.deepEqual(w.model.addChannel(w.alice(), 'CIO', { type: 'carrier-pigeon', config: odd, ord: 3 }).channel.config, odd);
  const c = (body) => codeOf(() => w.model.addChannel(w.alice(), 'CIO', body));
  assert.equal(c({ type: 'Buzz', config: {} }), 'bad_request');
  assert.equal(c({ type: '9lives', config: {} }), 'bad_request');
  assert.equal(c({ type: `a${'b'.repeat(32)}`, config: {} }), 'bad_request');
  assert.equal(c({ config: {} }), 'bad_request');
  assert.equal(c({ type: 'buzz' }), 'bad_request');
  assert.equal(c({ type: 'buzz', config: null }), 'bad_request');
  assert.equal(c({ type: 'buzz', config: ['CIO'] }), 'bad_request');
  assert.equal(c({ type: 'buzz', config: 'CIO' }), 'bad_request');
  assert.equal(c({ type: 'buzz', config: {}, ord: 1.5 }), 'bad_request');
  assert.equal(c({ type: 'buzz', config: { x: 'a'.repeat(16377) } }), 'bad_request');     // 16385 bytes as JSON
  assert.equal(c({ type: 'buzz', config: { x: 'a'.repeat(16376) } }), 'no error');        // exactly 16384
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(codeOf(() => w.model.addChannel(viewer.caller(), 'CIO', { type: 'buzz', config: buzz })), 'forbidden');
  assert.equal(w.events('channel_added').length, 3);
});

test('configured channels: update and remove; state untouched; events name the agent node; desiredChannels order', () => {
  const w = world();
  const a = w.create();
  const first = w.model.addChannel(w.alice(), a.id, { type: 'buzz', config: { identity: 'CIO' }, ord: 5 }).channel;
  const second = w.model.addChannel(w.alice(), a.id, { type: 'slack', config: { channel: '#cio' } }).channel;
  const third = w.model.addChannel(w.alice(), a.id, { type: 'email', config: { to: 'cio@x' } }).channel;
  assert.deepEqual(w.model.desiredChannels(a.id), [
    { id: second.id, type: 'slack', config: { channel: '#cio' }, ord: 0 },
    { id: third.id, type: 'email', config: { to: 'cio@x' }, ord: 0 },
    { id: first.id, type: 'buzz', config: { identity: 'CIO' }, ord: 5 },
  ]);
  w.db.prepare("UPDATE channels SET state = 'attached', detail = ? WHERE id = ?").run(JSON.stringify({ display: { text: 'Buzz #CIO' } }), first.id);
  w.clock.ms += 1000;
  const updated = w.model.updateChannel(w.alice(), 'CIO', first.id, { config: { identity: 'cio-2' }, ord: 1 }).channel;
  assert.deepEqual(updated.config, { identity: 'cio-2' });
  assert.equal(updated.state, 'attached');                           // only node reports change state
  assert.deepEqual(updated.display, { text: 'Buzz #CIO' });
  assert.equal(updated.changed_at, first.changed_at);
  assert.equal(w.model.updateChannel(w.alice(), a.id, first.id, { type: 'buzz2' }).channel.type, 'buzz2');
  w.model.updateChannel(w.alice(), a.id, first.id, { config: { identity: 'cio-2' }, ord: 1 });   // no change: no event
  assert.equal(codeOf(() => w.model.updateChannel(w.alice(), a.id, first.id, { config: [] })), 'bad_request');
  assert.equal(codeOf(() => w.model.updateChannel(w.alice(), a.id, 'nope', { ord: 1 })), 'not_found');
  w.model.removeChannel(w.alice(), a.id, first.id);
  assert.equal(codeOf(() => w.model.removeChannel(w.alice(), a.id, first.id)), 'not_found');
  assert.deepEqual(w.model.desiredChannels(a.id).map((x) => x.id), [second.id, third.id]);
  const events = w.db.prepare("SELECT type, node_id, agent_id, data FROM events WHERE type LIKE 'channel_%' ORDER BY seq").all();
  assert.deepEqual(events.map((e) => e.type), ['channel_added', 'channel_added', 'channel_added', 'channel_changed', 'channel_changed', 'channel_removed']);
  assert.ok(events.every((e) => e.node_id === w.office && e.agent_id === a.id));
  assert.deepEqual(JSON.parse(events[3].data), { channel_id: first.id,
    old: { type: 'buzz', config: { identity: 'CIO' }, ord: 5 }, new: { type: 'buzz', config: { identity: 'cio-2' }, ord: 1 } });
  assert.deepEqual(JSON.parse(events[5].data), { channel_id: first.id, type: 'buzz2', config: { identity: 'cio-2' } });
});

test('agent detail: full channels only with contact; viewers and lists get a summary', () => {
  const w = world();
  const a = w.create();
  w.model.addChannel(w.alice(), a.id, { type: 'buzz', config: { identity: 'CIO' } });
  assert.deepEqual(w.model.getAgent(w.alice(), a.id).agent.channels[0].config, { identity: 'CIO' });
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const [summary] = w.model.getAgent(viewer.caller(), a.id).agent.channels;
  assert.deepEqual(summary, { id: summary.id, type: 'buzz', source: 'configured', state: 'pending' });
  assert.equal(w.model.listAgents(w.alice()).agents[0].channels[0].config, undefined);
});
