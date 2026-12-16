const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, T0 } = require('../fixture');
const { nodeState } = require('./agents');

const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
const iso = (ms) => new Date(ms).toISOString();
const errOf = (fn) => { try { fn(); } catch (e) { return e; } return null; };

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
  assert.equal(Object.hasOwn(a, 'launcher'), false);
  assert.equal(a.workspace_label, null);
  assert.equal(a.session_id, null);
  assert.equal(a.expires_at, null);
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

test('sleep override is writable; sleep state is not; PATCH omission preserves and PUT omission clears', () => {
  const w = world();
  const a = w.create({ sleep_after: '90m', asleep_at: iso(T0), sleep_reason: 'idle 1s', last_wake_at: iso(T0) });
  assert.deepEqual([a.sleep_after, a.asleep_at, a.idle_since, a.sleep_reason, a.last_wake_at], ['90m', null, null, null, null]);
  const patch = (body) => w.model.updateAgent(w.alice(), a.id, body).agent;
  assert.equal(patch({ notes: 'unchanged' }).sleep_after, '90m');
  assert.equal(patch({ sleep_after: 'never' }).sleep_after, 'never');
  assert.equal(patch({ sleep_after: null }).sleep_after, null);
  for (const sleep_after of ['off', 'default', '1.5h', '0s', '1h\n', '9999999999d', 1]) {
    assert.equal(codeOf(() => patch({ sleep_after })), 'bad_request', String(sleep_after));
  }
  patch({ sleep_after: '3d' });
  assert.equal(w.model.updateAgent(w.alice(), a.id, w.body(), { replace: true }).agent.sleep_after, null);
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
  const carol = w.person('carol', [{ role: 'viewer', object_type: 'tag', object: { space: 'work', tag: 'marketing' } }]);
  assert.deepEqual(w.model.listAgents(carol.caller()).agents.map((a) => a.name), ['CIO']);
  assert.deepEqual(w.model.listSpaces(carol.caller()).spaces.map((s) => s.slug), ['work']);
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

test('expiration: explicit date canonicalizes, survives PATCH omission, edits, clears, and resets on PUT', () => {
  const w = world();
  const expiresAt = '2026-11-15T12:30:00.000Z';
  const a = w.create({ expires_at: '2026-11-15T14:30:00+02:00' });
  assert.equal(a.expires_at, expiresAt);
  assert.equal(w.model.agentRow(a.id).expires_at, expiresAt);
  assert.equal(w.model.listAgents(w.alice()).agents[0].expires_at, expiresAt);
  assert.equal(w.model.desiredFor(w.office).agents[0].expires_at, expiresAt);
  assert.equal(JSON.parse(w.events('agent_created')[0].data).agent.expires_at, expiresAt);
  assert.equal(w.model.updateAgent(w.alice(), a.id, { notes: 'keep deadline' }).agent.expires_at, expiresAt);
  const changedAt = '2026-11-16T12:30:00.000Z';
  const changed = w.model.updateAgent(w.alice(), a.id, { expires_at: changedAt }).agent;
  assert.ok(changed.revision > a.revision);
  assert.deepEqual(JSON.parse(w.events('agent_changed').at(-1).data).changes.expires_at, { old: expiresAt, new: changedAt });
  assert.equal(w.model.updateAgent(w.alice(), a.id, { expires_at: '2026-11-16T12:30:00Z' }).agent.revision, changed.revision);
  assert.equal(w.model.updateAgent(w.alice(), a.id, { expires_at: null }).agent.expires_at, null);
  w.model.updateAgent(w.alice(), a.id, { expires_at: expiresAt });
  assert.equal(w.model.updateAgent(w.alice(), a.id, w.body(), { replace: true }).agent.expires_at, null);
  assert.equal(w.model.updateAgent(w.alice(), a.id, w.body({ expires_at: expiresAt }), { replace: true }).agent.expires_at, expiresAt);
  assert.equal(w.model.retireAgent(w.alice(), a.id).agent.expires_at, expiresAt);
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.expires_at, expiresAt);
  assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { expires_at: null })), 'conflict');
});

test('expiration: invalid dates and non-timestamps reject create and PATCH without writes', () => {
  const w = world();
  const a = w.create();
  for (const expires_at of [false, 0, {}, [], '', 'soon', '2026-11-15', '2026-11-15T12:00:00',
    '2026-02-29T12:00:00Z', '2026-04-31T12:00:00Z', '2026-13-01T00:00:00Z', '2026-01-00T00:00:00Z',
    '2026-11-15T24:00:00Z', '2026-11-15T12:60:00Z', '2026-11-15T12:00:60Z', '2026-11-15T12:00:00+24:00']) {
    assert.equal(codeOf(() => w.create({ expires_at })), 'bad_request', JSON.stringify(expires_at));
    assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { expires_at })), 'bad_request', JSON.stringify(expires_at));
  }
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.expires_at, null);
  assert.equal(w.events('agent_created').length, 1);
  assert.equal(w.events('agent_changed').length, 0);
  assert.equal(w.create({ name: 'leap', expires_at: '2028-02-29T00:00:00Z' }).expires_at, '2028-02-29T00:00:00.000Z');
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

test('artifacts: flexible metadata, replacement and clearing, viewer access, and agent lifetime', () => {
  const w = world();
  const artifacts = [
    { url: 'https://example.net/report/?version=1#results', metadata: { title: 'Report', tags: ['experiment'], details: { score: 0.8, passed: true }, extra: null } },
    { url: 'http://example.net/demo/', metadata: {} },
  ];
  const a = w.create({ artifacts: [artifacts[0], { url: artifacts[1].url }] });
  assert.deepEqual(a.artifacts, artifacts);
  const viewer = w.person('reader', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.deepEqual(w.model.getAgent(viewer.caller(), a.id).agent.artifacts, artifacts);
  assert.deepEqual(w.model.listAgents(viewer.caller()).agents[0].artifacts, artifacts);
  assert.equal(codeOf(() => w.model.updateAgent(viewer.caller(), a.id, { artifacts: [] })), 'forbidden');
  assert.deepEqual(w.model.updateAgent(w.alice(), a.id, { notes: 'kept' }).agent.artifacts, artifacts);
  const replacement = [{ url: 'https://example.net/new/', metadata: { arbitrary: [1, { nested: 'value' }] } }];
  const changed = w.model.updateAgent(w.alice(), a.id, { artifacts: replacement }).agent;
  assert.deepEqual(changed.artifacts, replacement);
  assert.deepEqual(JSON.parse(w.events('agent_changed').at(-1).data).changes.artifacts, { old: artifacts, new: replacement });
  assert.equal(w.model.updateAgent(w.alice(), a.id, { artifacts: replacement }).agent.revision, changed.revision);
  assert.deepEqual(w.model.updateAgent(w.alice(), a.id, { artifacts: [] }).agent.artifacts, []);
  w.model.updateAgent(w.alice(), a.id, { artifacts: replacement });
  assert.deepEqual(w.model.updateAgent(w.alice(), a.id, w.body(), { replace: true }).agent.artifacts, []);
  w.model.updateAgent(w.alice(), a.id, { artifacts: replacement });
  assert.deepEqual(w.model.retireAgent(w.alice(), a.id).agent.artifacts, replacement);
  assert.deepEqual(w.model.getAgent(w.alice(), a.id).agent.artifacts, replacement);
  w.db.close();
});

test('artifacts: malformed pointers or metadata reject the whole update without changing stored artifacts', () => {
  const w = world();
  const artifacts = [{ url: 'https://example.net/report/', metadata: { title: 'Report' } }];
  const a = w.create({ artifacts });
  for (const invalid of [null, {}, ['https://example.net/'], [null], [{}], [{ url: 1 }],
    [{ url: '/relative' }], [{ url: 'https://' }], [{ url: 'javascript:alert(1)' }],
    [{ url: 'https://example.net/', metadata: null }], [{ url: 'https://example.net/', metadata: [] }],
    [{ url: 'https://example.net/', metadata: 'title' }], [{ url: 'https://example.net/', unknown: true }]]) {
    assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { artifacts: invalid })), 'bad_request');
  }
  assert.deepEqual(w.model.getAgent(w.alice(), a.id).agent.artifacts, artifacts);
  assert.equal(w.events('agent_changed').length, 0);
  w.db.close();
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
  assert.deepEqual(JSON.parse(w.events('agent_retired')[0].data), {});
  assert.equal(w.db.prepare('SELECT retired_cause FROM agents WHERE id = ?').get(a.id).retired_cause, null);   // a person's retire has no cause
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
  w.db.prepare(`INSERT INTO instances (node_id, id, kind, status, agent_id, observed_at) VALUES (?, 'w1:p1', 'omp', 'working', ?, ?)`)
    .run(w.office, a.id, iso(T0));
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.status, 'working');
});

test('last_active_at: now while working, else the latest status_changed to or from working, null with none', () => {
  const w = world();
  const a = w.create();
  const b = w.create({ name: 'b', space: 'personal' });
  const c = w.create({ name: 'c' });
  const status = (agent, old, nu) => w.model.tx(() => w.model.append({ type: 'status_changed', actor_id: w.office, node_id: w.office, agent_id: agent.id,
    data: { old, new: nu, instance_id: 'w1:p1' } }));
  const at = (ms, fn) => { w.clock.ms = ms; fn(); };
  const active = () => Object.fromEntries(w.model.listAgents(w.alice()).agents.map((x) => [x.name, x.last_active_at]));
  assert.deepEqual(active(), { CIO: null, b: null, c: null });
  at(T0 + 1_000, () => status(a, 'missing', 'working'));
  at(T0 + 2_000, () => status(b, 'missing', 'working'));
  at(T0 + 3_000, () => status(a, 'working', 'idle'));
  at(T0 + 4_000, () => status(a, 'idle', 'blocked'));                     // not involving working: ignored
  at(T0 + 5_000, () => status(c, 'missing', 'idle'));
  at(T0 + 6_000, () => w.model.tx(() => w.model.append({ type: 'tokens_changed', actor_id: w.office, agent_id: b.id, data: { old: 'working', new: [] } })));
  // one statement per list: each agent its own latest working transition
  assert.deepEqual(active(), { CIO: iso(T0 + 3_000), b: iso(T0 + 2_000), c: null });
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.last_active_at, iso(T0 + 3_000));
  assert.equal(w.model.getAgent(w.alice(), c.id).agent.last_active_at, null);
  // working (node online, bound instance working): the server's now at response time
  w.clock.ms = T0 + 60_000;
  w.db.prepare('UPDATE nodes SET connected = 1, last_seen_at = ? WHERE id = ?').run(iso(w.clock.ms), w.office);
  w.db.prepare(`INSERT INTO instances (node_id, id, kind, status, agent_id, observed_at) VALUES (?, 'w1:p1', 'omp', 'working', ?, ?)`)
    .run(w.office, c.id, iso(w.clock.ms));
  assert.equal(w.model.getAgent(w.alice(), c.id).agent.last_active_at, iso(T0 + 60_000));
  assert.equal(active().c, iso(T0 + 60_000));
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
  w.db.prepare(`INSERT INTO instances (node_id, id, workspace_label, cwd, kind, name, status, session_id, observed_at)
    VALUES (?, 'w3:p1', 'ops', '/home/alice/ops', 'claude', NULL, 'idle', 'S7', ?)`).run(w.office, iso(T0));
  const body = { node: w.office, instance_id: 'w3:p1', space: 'personal', name: 'ops', profile: 'cl' };
  const a = w.model.adoptAgent(w.alice(), body).agent;
  assert.equal(a.kind, 'claude');
  assert.equal(a.cwd, '/home/alice/ops');
  assert.equal(a.workspace_label, 'ops');
  assert.equal(a.session_id, 'S7');
  assert.equal(a.profile, 'cl');
  assert.equal(a.relaunch_on_exit, true);                                  // adopted by a person: relaunched like any agent
  assert.equal(w.db.prepare("SELECT agent_id FROM instances WHERE id = 'w3:p1'").get().agent_id, a.id);
  assert.equal(JSON.parse(w.events('adopted')[0].data).instance_id, 'w3:p1');
  // bound as it is made, so no report will ever show it gaining its pane: its first status is logged with the adoption
  const first = w.db.prepare("SELECT seq, actor_id, agent_id, node_id, data FROM events WHERE type = 'status_changed' ORDER BY seq").all();
  assert.deepEqual(first.map((e) => [e.agent_id, e.node_id, JSON.parse(e.data)]), [[a.id, w.office, { old: 'missing', new: 'idle', instance_id: 'w3:p1' }]]);
  assert.ok(first[0].seq > w.events('adopted')[0].seq);
  assert.equal(first[0].actor_id, w.events('adopted')[0].actor_id);
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), body)), 'conflict');
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w9:p9' })), 'not_found');
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { ...body, instance_id: undefined })), 'bad_request');
});

test('adopt: the name and the profile default to what the host says of the instance; what it does not say must be given', () => {
  const w = world();
  const seen = (id, name, profile) => w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, profile, status, observed_at)
    VALUES (?, ?, '/home/alice/ops', 'claude', ?, ?, 'idle', ?)`).run(w.office, id, name, profile, iso(T0));
  const body = { node: w.office, space: 'personal' };
  seen('w1:p1', 'ops', null); // herdr names its agents and says no profile
  assert.deepEqual(errOf(() => w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w1:p1' })).detail, 'missing profile');
  const named = w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w1:p1', profile: 'cl' }).agent;
  assert.deepEqual([named.name, named.profile], ['ops', 'cl']);
  seen('w2:p1', null, null);
  assert.deepEqual(errOf(() => w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w2:p1', profile: 'cl' })).detail, 'missing name');
  seen('w3:p1', `  ${'t'.repeat(70)}  `, 'cl'); // a host's own name is kept as rostr keeps names
  const both = w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w3:p1' }).agent;
  assert.deepEqual([both.name, both.profile], ['t'.repeat(64), 'cl']);
  seen('w4:p1', 'theirs', 'theirs');
  const given = w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w4:p1', name: 'mine', profile: 'cl' }).agent;
  assert.deepEqual([given.name, given.profile], ['mine', 'cl']);
});

test('adopt: optional expiration uses the same validation, canonicalization and default', () => {
  const w = world();
  const body = { node: w.office, instance_id: 'w3:p1', space: 'work', name: 'ops', profile: 'omp' };
  const insert = (pane) => w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, status, observed_at)
    VALUES (?, ?, '/ops', 'omp', 'idle', ?)`).run(w.office, pane, iso(T0));
  insert('w3:p1');
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { ...body, expires_at: '2026-02-30T00:00:00Z' })), 'bad_request');
  assert.equal(w.db.prepare("SELECT agent_id FROM instances WHERE id = 'w3:p1'").get().agent_id, null);
  const a = w.model.adoptAgent(w.alice(), { ...body, expires_at: '2026-11-15T14:00:00+02:00' }).agent;
  assert.equal(a.expires_at, '2026-11-15T12:00:00.000Z');
  assert.equal(w.model.desiredFor(w.office).agents.find((agent) => agent.id === a.id).expires_at, a.expires_at);
  insert('w4:p1');
  assert.equal(w.model.adoptAgent(w.alice(), { ...body, instance_id: 'w4:p1', name: 'forever' }).agent.expires_at, null);
});

test('configured channels: config is opaque; only type, JSON object, 16 KB and ord are checked', () => {
  const w = world();
  w.create();
  const buzz = { identity: 'CIO', npub: 'npub1abc', relay: 'wss://buzz.example', channel: 'c1' };
  const { channel } = w.model.addChannel(w.alice(), 'CIO', { type: 'buzz', config: buzz });
  assert.deepEqual(channel, { id: channel.id, type: 'buzz', source: 'configured', label: null, config: buzz, display: null, state: 'pending',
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
  assert.deepEqual(summary, { id: summary.id, type: 'buzz', source: 'configured', label: null, state: 'pending' });
  assert.equal(w.model.listAgents(w.alice()).agents[0].channels[0].config, undefined);
});

test('reports_to: an agent or a person; the view names it, null clears; each change bumps the revision and logs old → new', () => {
  const w = world();
  const cto = w.create({ name: 'CTO', space: 'personal', node: w.laptop });
  const a = w.create();
  const viaAgent = w.model.updateAgent(w.alice(), 'CIO', { reports_to: 'CTO' }).agent;
  assert.deepEqual(viaAgent.reports_to, { type: 'agent', principal_id: cto.principal_id, agent_id: cto.id, name: 'CTO', space: 'personal', retired: false });
  assert.ok(viaAgent.revision > a.revision);
  assert.equal(w.model.desiredRow(w.model.agentRow(a.id)).reports_to, cto.principal_id);   // a node gets the principal id
  const viaPerson = w.model.updateAgent(w.alice(), a.id, { reports_to: w.boot.principal_id }).agent;
  assert.deepEqual(viaPerson.reports_to, { type: 'person', principal_id: w.boot.principal_id, name: 'alice' });
  const cleared = w.model.updateAgent(w.alice(), a.id, { reports_to: null }).agent;
  assert.equal(cleared.reports_to, null);
  assert.equal(w.model.updateAgent(w.alice(), a.id, { reports_to: null }).agent.revision, cleared.revision);   // unchanged: no bump
  const events = w.events('reports_to_changed');
  assert.deepEqual(events.map((e) => JSON.parse(e.data)), [
    { old: null, new: cto.principal_id }, { old: cto.principal_id, new: w.boot.principal_id }, { old: w.boot.principal_id, new: null }]);
  assert.ok(events.every((e) => e.agent_id === a.id && e.node_id === w.office && e.actor_id === w.boot.principal_id));
  assert.equal(w.events('agent_changed').length, 0);                  // reports_to has its own event
});

test('reports_to: on create; kept by PUT and by an echoed GET body; a retired target shows retired', () => {
  const w = world();
  const cto = w.create({ name: 'CTO' });
  const a = w.create({ name: 'dev', reports_to: cto.id });
  assert.equal(a.reports_to.agent_id, cto.id);
  assert.deepEqual(w.events('reports_to_changed').map((e) => [e.agent_id, JSON.parse(e.data)]), [[a.id, { old: null, new: cto.principal_id }]]);
  const put = w.model.updateAgent(w.alice(), a.id, w.body({ name: 'dev', notes: 'x' }), { replace: true }).agent;
  assert.equal(put.reports_to.agent_id, cto.id);
  const echoed = w.model.updateAgent(w.alice(), a.id, { ...put, notes: 'y' }).agent;   // GET shape sent back
  assert.equal(echoed.reports_to.agent_id, cto.id);
  assert.equal(echoed.notes, 'y');
  w.model.retireAgent(w.alice(), cto.id);
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.reports_to.retired, true);
});

test('reports_to: rejections — manage, invisible or unknown target, person without a space grant, self, loop, retired, type', () => {
  const w = world();
  const a = w.create();
  const b = w.create({ name: 'B' });
  const c = w.create({ name: 'C' });
  const hidden = w.create({ name: 'secret', space: 'personal', node: w.laptop });
  const set = (ref, to, caller = w.alice()) => codeOf(() => w.model.updateAgent(caller, ref, { reports_to: to }));
  const op = w.person('op', [{ role: 'operator', object_type: 'agent', object: { agent: a.id } },
    { role: 'viewer', object_type: 'agent', object: { agent: b.id } }]);
  const viewer = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(set(a.id, b.id, viewer.caller()), 'forbidden');                // needs manage on the agent
  assert.equal(set(a.id, hidden.id, op.caller()), 'not_found');               // a target the caller cannot see
  assert.equal(set(a.id, 'secret', op.caller()), 'not_found');
  assert.equal(set(a.id, b.id, op.caller()), 'no error');                      // seeing is enough on the target
  const outsider = w.person('outsider', [{ role: 'viewer', object_type: 'space', object: { space: 'personal' } }]);
  assert.equal(set(a.id, outsider.id), 'not_found');                           // a person needs a grant on the agent's space
  assert.equal(set(a.id, '01890000-0000-7000-8000-000000000000'), 'not_found');
  assert.equal(codeOf(() => w.model.createAgent(w.alice(), w.body({ name: 'n', reports_to: outsider.id }))), 'not_found');
  assert.equal(codeOf(() => w.model.createAgent(w.alice(), w.body({ name: 'n', space: 'personal', reports_to: outsider.id }))), 'no error');
  const expired = w.person('gone', [{ role: 'viewer', object_type: 'space', object: { space: 'work' }, expires_at: '2026-01-01T00:00:00Z' }]);
  assert.equal(set(a.id, expired.id), 'not_found');
  w.model.issueGrant(w.alice(), { subject_type: 'principal', subject: { principal: outsider.id }, role: 'viewer', object_type: 'space', object: { space: 'work' } });
  assert.equal(set(a.id, outsider.id), 'no error');
  assert.equal(set(a.id, a.id), 'bad_request');                                // not itself
  assert.equal(set(a.id, b.id), 'no error');                                   // CIO → B
  assert.equal(set(b.id, c.id), 'no error');                                   // B → C
  let err;
  try { w.model.updateAgent(w.alice(), c.id, { reports_to: a.id }); } catch (e) { err = e; }   // C → CIO closes the loop
  assert.equal(err.code, 'conflict');
  assert.match(err.detail, /loop/);
  assert.equal(set(c.id, w.boot.principal_id), 'no error');                    // a person ends the chain
  w.model.retireAgent(w.alice(), hidden.id);
  assert.equal(set(c.id, hidden.id), 'conflict');                              // retired, by id
  assert.equal(set(c.id, 'secret'), 'not_found');                              // names resolve live agents only
  assert.equal(set(c.id, 42), 'bad_request');
  assert.equal(w.model.getAgent(w.alice(), c.id).agent.reports_to.type, 'person');
});

test('reports_to: an agent target the caller cannot see is { hidden: true }; a person is always named', () => {
  const w = world();
  const boss = w.create({ name: 'boss', space: 'personal', node: w.laptop });
  const a = w.create({ reports_to: boss.id });
  const v = w.person('v', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.deepEqual(w.model.getAgent(v.caller(), a.id).agent.reports_to, { hidden: true });
  assert.deepEqual(w.model.listAgents(v.caller()).agents[0].reports_to, { hidden: true });
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.reports_to.name, 'boss');
  w.model.updateAgent(w.alice(), a.id, { reports_to: w.boot.principal_id });
  assert.equal(w.model.getAgent(v.caller(), a.id).agent.reports_to.name, 'alice');
});

test('list: retired agents are left out unless status=retired, which lists only them, with the other filters', () => {
  const w = world();
  const old = w.create({ name: 'old', tags: ['x'] });
  w.create({ tags: ['x'] });
  w.create({ name: 'elsewhere', space: 'personal', node: w.laptop });
  w.model.retireAgent(w.alice(), old.id);
  w.model.retireAgent(w.alice(), 'elsewhere');
  const names = (q) => w.model.listAgents(w.alice(), q).agents.map((a) => a.name);
  assert.deepEqual(names({}), ['CIO']);
  assert.deepEqual(names({ tag: 'x' }), ['CIO']);
  assert.deepEqual(names({ status: 'retired' }), ['elsewhere', 'old']);
  assert.deepEqual(names({ status: 'retired', space: 'work' }), ['old']);
  assert.deepEqual(names({ status: 'node_offline' }), ['CIO']);
  assert.deepEqual(w.model.listAgents(w.person('nobody').caller(), { status: 'retired' }).agents, []);
});

test('adopt: placement is checked before the instance is looked at, so instances and their agents cannot be probed', () => {
  const w = world();
  const bound = w.create();
  const insert = w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, status, agent_id, observed_at) VALUES (?, ?, '/x', 'claude', 'idle', ?, ?)`);
  insert.run(w.office, 'w1:p1', bound.id, iso(T0));
  insert.run(w.office, 'w1:p2', null, iso(T0));
  const probe = (caller, pane) => { try { w.model.adoptAgent(caller, { node: w.office, instance_id: pane, space: 'work', name: 'n', profile: 'cl' }); } catch (e) { return e; } return null; };
  const stranger = w.person('stranger');
  const spaceOp = w.person('op', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  for (const who of [stranger, spaceOp]) {
    const answers = ['w1:p1', 'w1:p2', 'w9:p9'].map((pane) => probe(who.caller(), pane));
    assert.deepEqual(answers.map((e) => e.code), ['forbidden', 'forbidden', 'forbidden']);
    assert.ok(answers.every((e) => !e.detail.includes(bound.id)));
  }
  assert.equal(probe(w.alice(), 'w1:p1').code, 'conflict');                // someone who may place agents there still learns why
  assert.equal(probe(w.alice(), 'w9:p9').code, 'not_found');
  assert.equal(probe(w.alice(), 'w1:p2'), null);
});

test('wrong-typed fields are bad requests, never an internal error', () => {
  const w = world();
  const a = w.create();
  const c = (o) => codeOf(() => w.model.createAgent(w.alice(), w.body({ name: 'n', ...o })));
  for (const bad of [{}, true, 7, ['work']]) {
    assert.equal(c({ space: bad }), 'bad_request');
    assert.equal(c({ node: bad }), 'bad_request');
    assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { space: bad })), 'bad_request');
    assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { node_id: bad })), 'bad_request');
    const adopt = { node: w.office, instance_id: 'w1:p1', space: 'work', name: 'n', profile: 'cl' };
    for (const k of ['node', 'instance_id', 'space']) assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { ...adopt, [k]: bad })), 'bad_request');
  }
  assert.equal(codeOf(() => w.model.addChannel(w.alice(), a.id, { type: ['buzz'], config: {} })), 'bad_request');
  const ch = w.model.addChannel(w.alice(), a.id, { type: 'buzz', config: {} }).channel;
  assert.equal(codeOf(() => w.model.updateChannel(w.alice(), a.id, ch.id, { type: ['slack'] })), 'bad_request');
});

test('size limits: notes 16 KB, artifacts 64 KB as JSON, 64 tags, cwd 4096 characters', () => {
  const w = world();
  const a = w.create();
  const patch = (body) => codeOf(() => w.model.updateAgent(w.alice(), a.id, body));
  assert.equal(patch({ notes: 'n'.repeat(16384) }), 'no error');
  assert.equal(patch({ notes: 'n'.repeat(16385) }), 'bad_request');
  assert.equal(patch({ notes: 'é'.repeat(8193) }), 'bad_request');           // bytes, not characters
  const tags = (n) => Array.from({ length: n }, (_, i) => `t${i}`);
  assert.equal(patch({ tags: tags(64) }), 'no error');
  assert.equal(patch({ tags: tags(65) }), 'bad_request');
  const artifact = (size) => ({ url: 'https://example.net/a', metadata: { blob: 'x'.repeat(size) } });
  assert.equal(patch({ artifacts: [artifact(30_000), artifact(30_000)] }), 'no error');
  assert.equal(patch({ artifacts: [artifact(30_000), artifact(30_000), artifact(6_000)] }), 'bad_request');
  assert.equal(patch({ cwd: `/${'d'.repeat(4095)}` }), 'no error');
  assert.equal(patch({ cwd: `/${'d'.repeat(4096)}` }), 'bad_request');
  assert.equal(codeOf(() => w.model.createAgent(w.alice(), w.body({ name: 'big', notes: 'n'.repeat(16385) }))), 'bad_request');
  const stored = w.model.getAgent(w.alice(), a.id).agent;
  assert.deepEqual([stored.notes.length, stored.tags.length, stored.artifacts.length], [16384, 64, 2]);
});

test('cwd is stored as one canonical absolute folder on create, update and adopt; anything else is refused', () => {
  const w = world();
  const a = w.create({ cwd: '/home/alice//agents/./CIO/' });
  assert.equal(a.cwd, '/home/alice/agents/CIO');
  assert.equal(w.model.updateAgent(w.alice(), a.id, { cwd: '/home/alice/agents/x/../CIO/' }).agent.cwd, '/home/alice/agents/CIO');
  assert.equal(w.events('agent_changed').length, 0);                          // the same folder spelled another way is no change
  assert.equal(w.model.updateAgent(w.alice(), a.id, w.body({ cwd: '/srv/' }), { replace: true }).agent.cwd, '/srv');
  for (const cwd of ['~/agents/CIO', 'agents/CIO', '', './x', '/a\0b', 7]) {
    assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { cwd })), 'bad_request');
    assert.equal(codeOf(() => w.model.createAgent(w.alice(), w.body({ name: 'n', cwd }))), 'bad_request');
  }
  const pane = w.db.prepare(`INSERT INTO instances (node_id, id, workspace_label, cwd, kind, status, session_id, observed_at) VALUES (?, ?, ?, ?, 'claude', 'idle', ?, ?)`);
  pane.run(w.office, 'w3:p1', 'L'.repeat(80), '/home/alice/ops/', '--resume-all', iso(T0));
  pane.run(w.office, 'w3:p2', null, 'ops', null, iso(T0));
  const adopted = w.model.adoptAgent(w.alice(), { node: w.office, instance_id: 'w3:p1', space: 'work', name: 'ops', profile: 'cl' }).agent;
  assert.equal(adopted.cwd, '/home/alice/ops');
  assert.equal(adopted.workspace_label, 'L'.repeat(64));                      // an observed label longer than a label may be is cut
  assert.equal(adopted.session_id, null);                                     // a session that would read as an option is not recorded
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { node: w.office, instance_id: 'w3:p2', space: 'work', name: 'rel', profile: 'cl' })), 'invalid');
});

// What a node's client said of the system it serves, at its last hello.
const T3 = { type: 't3code', id: 'env-1', can: [], describes: 'host', durable: true, reads: ['model'] };
const HERDR = { type: 'herdr', id: 'default', can: ['launch', 'rename', 'relabel', 'close', 'sleep'], describes: 'rostr', durable: false, reads: ['usage', 'model', 'effort'] };
const serving = (w, node, host) => w.model.nodeConnected(node, { host, profiles: ['omp', 'cl'], accepted_spaces: ['work', 'personal'] });

test('kind: any id; where the host launches it must be a program rostr can start again, also before the node ever connected', () => {
  const w = world();
  for (const host of [null, HERDR]) {
    if (host) serving(w, w.office, host);
    assert.equal(w.create({ name: `on ${host?.type}`, kind: 'pi' }).kind, 'pi');
    assert.deepEqual(errOf(() => w.create({ name: 'g', kind: 'gemini' }))?.detail, 'unknown kind gemini');
    assert.equal(codeOf(() => w.create({ name: 'g', kind: 'gemini' })), 'invalid');
    assert.equal(codeOf(() => w.model.updateAgent(w.alice(), `on ${host?.type}`, { kind: 'gemini' })), 'invalid');
  }
  for (const kind of ['Claude', 'a b', '9lives', '', 'x'.repeat(33), 7]) assert.equal(codeOf(() => w.create({ name: 'g', kind })), 'invalid', String(kind));
});

test('a host that cannot launch is given no agent to start: 409 host_cannot_launch on create and on a move there; its agents are adopted', () => {
  const w = world();
  serving(w, w.laptop, T3);
  const refused = errOf(() => w.create({ node: w.laptop }));
  assert.deepEqual([refused.code, refused.detail], ['host_cannot_launch', 'laptop runs its agents in t3code, where rostr starts none; adopt one it shows instead']);
  const a = w.create();
  assert.equal(codeOf(() => w.model.updateAgent(w.alice(), a.id, { node: w.laptop })), 'host_cannot_launch');
  assert.equal(w.model.agentRow(a.id).node_id, w.office);
  assert.equal(w.events('agent_created').length, 1);
  // an instance it shows becomes an agent whatever its kind: nothing there is ever started by rostr
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, profile, status, session_id, observed_at)
    VALUES (?, 'thread-1', '/home/alice/app', 'gemini', 'Fix the build', 'gemini-work', 'idle', 'thread-1', ?)`).run(w.laptop, iso(T0));
  const adopted = w.model.adoptAgent(w.alice(), { node: w.laptop, instance_id: 'thread-1', space: 'work' }).agent;
  assert.deepEqual([adopted.name, adopted.kind, adopted.profile, adopted.session_id], ['Fix the build', 'gemini', 'gemini-work', 'thread-1']);
  // the same instance on a host that launches: rostr could not start a gemini again
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, status, observed_at) VALUES (?, 'w1:p1', '/x', 'gemini', 'g', 'idle', ?)`).run(w.office, iso(T0));
  assert.equal(codeOf(() => w.model.adoptAgent(w.alice(), { node: w.office, instance_id: 'w1:p1', space: 'work', profile: 'cl' })), 'invalid');
});

test("on a host that describes its agents, a person cannot change what the instance says (name, kind, folder, profile, label); the rest is rostr's", () => {
  const w = world();
  serving(w, w.laptop, T3);
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, profile, status, session_id, observed_at)
    VALUES (?, 'thread-1', '/home/alice/app', 'codex', 'Fix the build', 'codex-work', 'idle', 'thread-1', ?)`).run(w.laptop, iso(T0));
  const a = w.model.adoptAgent(w.alice(), { node: w.laptop, instance_id: 'thread-1', space: 'work' }).agent;
  for (const body of [{ name: 'mine' }, { kind: 'claude' }, { cwd: '/elsewhere' }, { profile: 'other' }, { workspace_label: 'app' }]) {
    const e = errOf(() => w.model.updateAgent(w.alice(), a.id, body));
    assert.deepEqual([e?.code, e?.detail], ['conflict', "in t3code an agent's name, kind, folder, profile and workspace label are its instance's: change them there"], JSON.stringify(body));
  }
  const edited = w.model.updateAgent(w.alice(), a.id, { notes: 'watch this one', tags: ['build'], name: 'Fix the build' }).agent; // an echoed name is no change
  assert.deepEqual([edited.notes, edited.tags, edited.name], ['watch this one', ['build'], 'Fix the build']);
  // moved to a host rostr names agents on, it is rostr's to describe again (the move itself must be possible there)
  serving(w, w.office, HERDR);
  const moved = w.model.updateAgent(w.alice(), a.id, { node: w.office, name: 'mine', profile: 'cl' }).agent;
  assert.deepEqual([moved.node_id, moved.name, moved.profile], [w.office, 'mine', 'cl']);
  assert.equal(moved.session_id, null, 'a thread id is not a native resume target');
  assert.deepEqual(w.model.desiredFor(w.laptop).released, { 'thread-1': null });
  assert.equal(w.model.updateAgent(w.alice(), a.id, { name: 'renamed' }).agent.name, 'renamed');
});

test('rebind: herdr -> t3code (untracked and takeover) keeps id, reports_to, tags, notes, artifacts, grants and history', () => {
  const w = world();
  serving(w, w.office, HERDR);
  serving(w, w.laptop, T3);
  const boss = w.create({ name: 'boss', cwd: '/home/alice/boss' });
  const artifacts = [{ url: 'https://example.net/plan', metadata: { title: 'Plan' } }];
  const expiresAt = '2099-12-01T00:00:00.000Z';
  const a = w.create({
    name: 'standing', kind: 'omp', node: w.office, profile: 'omp', cwd: '/home/alice/work',
    reports_to: boss.id, tags: ['core', 'standing'], notes: 'keep me', artifacts, expires_at: expiresAt,
    sleep_after: 'never', relaunch_on_exit: false,
  });
  const watcher = w.person('watcher', [{ role: 'member', object_type: 'agent', object: { agent: a.id } }]);
  w.db.prepare(`INSERT INTO instances (node_id, id, uid, cwd, kind, name, status, session_id, observed_at)
    VALUES (?, 'w1:p1', 'u1', '/home/alice/work', 'omp', 'standing', 'working', 'S-old', ?)`).run(w.office, iso(T0));
  w.db.prepare('UPDATE instances SET agent_id = ? WHERE node_id = ? AND id = ?').run(a.id, w.office, 'w1:p1');

  // 1) Untracked T3 thread (any kind id allowed; name/profile taken from instance because describes === 'host')
  w.db.prepare(`INSERT INTO instances (node_id, id, workspace_label, cwd, kind, name, profile, status, session_id, observed_at)
    VALUES (?, 'thread-1', 'proj', '/home/alice/t3-work', 'acp', 'Standing Thread', 'acp-work', 'idle', 'thread-1', ?)`).run(w.laptop, iso(T0));
  w.clock.ms += 5_000;
  const rebound = w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1', name: 'ignored-name' }).agent;
  assert.equal(rebound.id, a.id);
  assert.equal(rebound.principal_id, a.principal_id);
  assert.equal(rebound.space_id, a.space_id);
  assert.equal(rebound.node_id, w.laptop);
  assert.equal(rebound.kind, 'acp');
  assert.equal(rebound.profile, 'acp-work');
  assert.equal(rebound.name, 'Standing Thread');
  assert.equal(rebound.cwd, '/home/alice/t3-work');
  assert.equal(rebound.workspace_label, 'proj');
  assert.equal(rebound.session_id, 'thread-1');
  assert.equal(rebound.reports_to.agent_id, boss.id);
  assert.deepEqual(rebound.tags, ['core', 'standing']);
  assert.equal(rebound.notes, 'keep me');
  assert.deepEqual(rebound.artifacts, artifacts);
  assert.equal(rebound.expires_at, expiresAt);
  assert.equal(rebound.sleep_after, 'never');
  assert.equal(rebound.relaunch_on_exit, false);
  assert.equal(rebound.enabled, true);
  assert.equal(rebound.resume, true);
  assert.equal(rebound.status, 'idle');
  assert.equal(rebound.status_since, iso(T0 + 5_000));
  assert.ok(rebound.revision > a.revision);
  // Old instance unbound; new instance bound; watcher's agent grant still works
  assert.equal(w.db.prepare('SELECT agent_id FROM instances WHERE node_id = ? AND id = ?').get(w.office, 'w1:p1').agent_id, null);
  assert.equal(w.db.prepare('SELECT agent_id FROM instances WHERE node_id = ? AND id = ?').get(w.laptop, 'thread-1').agent_id, a.id);
  assert.equal(w.model.getAgent(watcher.caller(), a.id).agent.id, a.id);
  // Events: agent_rebound + status_changed (working -> idle)
  const [rebEv] = w.events('agent_rebound');
  assert.equal(rebEv.agent_id, a.id);
  assert.equal(rebEv.node_id, w.laptop);
  assert.deepEqual(JSON.parse(rebEv.data).old_node_id, w.office);
  assert.deepEqual(JSON.parse(rebEv.data).old_instance_id, 'w1:p1');
  assert.deepEqual(JSON.parse(rebEv.data).instance_id, 'thread-1');
  const statusEvs = w.events('status_changed');
  assert.deepEqual(JSON.parse(statusEvs.at(-1).data), { old: 'working', new: 'idle', instance_id: 'thread-1' });

  // 2) Idempotent rebind: same node + same instance_id changes nothing
  const revBefore = rebound.revision;
  const evCountBefore = w.events('agent_rebound').length;
  const same = w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1' }).agent;
  assert.equal(same.revision, revBefore);
  assert.equal(w.events('agent_rebound').length, evCountBefore);

  // 3) Auto-registered instance on T3: conflict without takeover, succeeds with takeover and transfers observed channels
  w.model.applyReport(w.laptop, {
    revision: w.model.desiredFor(w.laptop).revision,
    instances: [
      { id: 'thread-1', workspace_label: 'proj', cwd: '/home/alice/t3-work', kind: 'acp', name: 'Standing Thread', profile: 'acp-work', status: 'idle', session_id: 'thread-1', agent_id: a.id },
      { id: 'thread-2', workspace_label: 'proj2', cwd: '/home/alice/t3-two', kind: 'gemini', name: 'Auto Thread', profile: 'gemini-work', status: 'working', session_id: 'thread-2', agent_id: null },
    ],
    agent_changes: [{ op: 'register', instance_id: 'thread-2', space: 'work', name: 'Auto Thread', kind: 'gemini', cwd: '/home/alice/t3-two', profile: 'gemini-work', workspace_label: 'proj2', session_id: 'thread-2', reports_to: null }],
  });
  const dup = w.model.listAgents(w.alice(), { node: w.laptop, name: 'Auto Thread' }).agents[0];
  assert.ok(dup && dup.id !== a.id);
  w.model.applyReport(w.laptop, {
    revision: w.model.desiredFor(w.laptop).revision,
    instances: [
      { id: 'thread-1', workspace_label: 'proj', cwd: '/home/alice/t3-work', kind: 'acp', name: 'Standing Thread', profile: 'acp-work', status: 'idle', session_id: 'thread-1', agent_id: a.id },
      { id: 'thread-2', workspace_label: 'proj2', cwd: '/home/alice/t3-two', kind: 'gemini', name: 'Auto Thread', profile: 'gemini-work', status: 'working', session_id: 'thread-2', agent_id: dup.id },
    ],
    channels: [
      { agent_id: a.id, type: 't3-thread', source: 'observed', config: { thread_id: 'thread-1' }, display: { text: 'thread 1' }, label: 'Standing Thread' },
      { agent_id: dup.id, type: 't3-thread', source: 'observed', config: { thread_id: 'thread-2' }, display: { text: 'thread 2' }, label: 'Auto Thread' },
    ],
  });
  const conflictErr = errOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-2' }));
  assert.deepEqual([conflictErr.code, conflictErr.detail], ['conflict', `instance thread-2 is already bound to ${dup.id}`]);

  const guarded = { node: w.laptop, instance_id: 'thread-2', takeover_registered: true, expect_cwd: '/home/alice/t3-two/', relaunch_on_exit: true };
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { ...guarded, expect_cwd: '/wrong' })), 'conflict');
  assert.equal(w.model.agentRow(dup.id).retired_at, null);
  assert.equal(w.model.agentRow(a.id).session_id, 'thread-1');
  const taken = w.model.rebindAgent(w.alice(), a.id, guarded).agent;
  assert.equal(taken.relaunch_on_exit, true);
  assert.equal(w.model.desiredFor(w.laptop).agents.find((x) => x.id === a.id).relaunch_on_exit, true);
  assert.equal(taken.id, a.id);
  assert.equal(taken.name, 'Auto Thread');
  assert.equal(taken.kind, 'gemini');
  assert.equal(taken.profile, 'gemini-work');
  assert.equal(taken.status, 'working');
  // Duplicate retired with cause 'rebound', reason 'taken_over', into: a.id
  const dupRow = w.model.agentRow(dup.id);
  assert.ok(dupRow.retired_at);
  assert.equal(dupRow.retired_cause, 'rebound');
  const retiredEv = w.events('agent_retired').find((e) => e.agent_id === dup.id);
  assert.deepEqual(JSON.parse(retiredEv.data), { cause: 'rebound', reason: 'taken_over', into: a.id });
  // Contact resolves immediately with zero wait (no duplicate t3-thread rows)
  const contact = w.model.contact(watcher.caller(), a.id);
  assert.equal(contact.channels.length, 1);
  assert.equal(contact.channels[0].type, 't3-thread');
  assert.equal(contact.channels[0].state, 'ok');
  assert.deepEqual(contact.channels[0].config, { thread_id: 'thread-2' });
  assert.equal(contact.channels[0].display.text, 'thread 2');

  // 4) Cross-node rebind marks old node's observed channels gone so rapid rebind back to a different pane never exposes stale ok contact
  w.model.applyReport(w.office, {
    revision: w.model.desiredFor(w.office).revision,
    instances: [{ id: 'w1:p2', uid: 'u2', cwd: '/home/alice/work', kind: 'omp', name: 'standing-2', status: 'idle', session_id: 'S-2', agent_id: null }],
  });
  w.db.prepare(`INSERT INTO channels (id, agent_id, type, config, source, node_id, state, detail, ord, verified_at, changed_at, created_by, created_at)
    VALUES ('ch-old-herdr', ?, 'herdr-pane', '{"pane_id":"w1:p1"}', 'observed', ?, 'ok', '{}', 100, ?, ?, ?, ?)`)
    .run(a.id, w.office, iso(T0), iso(T0), w.office, iso(T0));
  w.model.rebindAgent(w.alice(), a.id, { node: w.office, instance_id: 'w1:p2', profile: 'omp', name: 'standing' });
  const oldHerdrCh = w.db.prepare("SELECT state FROM channels WHERE id = 'ch-old-herdr'").get();
  assert.equal(oldHerdrCh.state, 'gone');
  const oldT3Ch = w.db.prepare("SELECT state FROM channels WHERE agent_id = ? AND node_id = ? AND type = 't3-thread'").get(a.id, w.laptop);
  assert.equal(oldT3Ch.state, 'gone');
});

test('rebind: t3code -> herdr (rebind to existing pane AND edit to relaunch) enforces kind and profile rules', () => {
  const w = world();
  serving(w, w.office, HERDR);
  serving(w, w.laptop, T3);
  w.db.prepare(`INSERT INTO instances (node_id, id, workspace_label, cwd, kind, name, profile, status, session_id, observed_at)
    VALUES (?, 'thread-1', 'app', '/home/alice/app', 'gemini', 'T3 Agent', 'gemini-work', 'idle', 'thread-1', ?)`).run(w.laptop, iso(T0));
  const a = w.model.adoptAgent(w.alice(), { node: w.laptop, instance_id: 'thread-1', space: 'work' }).agent;

  // Unrunnable kind on launching host -> 422 invalid
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, status, observed_at)
    VALUES (?, 'w1:p9', '/home/alice/app', 'gemini', 'g', 'idle', ?)`).run(w.office, iso(T0));
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.office, instance_id: 'w1:p9', profile: 'cl' })), 'invalid');

  // Runnable pane on herdr (no instance profile, and existing 'gemini-work' is not in herdr's profiles ['omp', 'cl'])
  w.db.prepare(`INSERT INTO instances (node_id, id, workspace_label, cwd, kind, name, status, session_id, observed_at)
    VALUES (?, 'w2:p1', 'ws', '/home/alice/herdr-app', 'claude', 'pane-name', 'idle', 'S-herdr', ?)`).run(w.office, iso(T0));
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.office, instance_id: 'w2:p1' })), 'bad_request');

  // With explicit profile (and optional name; omitted keeps existing name on rostr-described host)
  const back = w.model.rebindAgent(w.alice(), a.id, { node: w.office, instance_id: 'w2:p1', profile: 'cl', name: 'back-on-herdr' }).agent;
  assert.deepEqual([back.id, back.node_id, back.kind, back.profile, back.name, back.cwd, back.session_id],
    [a.id, w.office, 'claude', 'cl', 'back-on-herdr', '/home/alice/herdr-app', 'S-herdr']);

  // On herdr, agent can now be edited to relaunch / move again via PATCH
  const edited = w.model.updateAgent(w.alice(), a.id, { name: 'relaunched', profile: 'omp', kind: 'omp' }).agent;
  assert.deepEqual([edited.name, edited.profile, edited.kind], ['relaunched', 'omp', 'omp']);

  // Rebind from herdr to another pane on herdr without --profile falls back to existing valid profile ('omp')
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, status, session_id, observed_at)
    VALUES (?, 'w2:p2', '/home/alice/herdr-two', 'omp', 'ignored-pane-name', 'working', 'S-2', ?)`).run(w.office, iso(T0));
  const sameHost = w.model.rebindAgent(w.alice(), a.id, { node: w.office, instance_id: 'w2:p2' }).agent;
  assert.deepEqual([sameHost.profile, sameHost.name, sameHost.cwd, sameHost.session_id], ['omp', 'relaunched', '/home/alice/herdr-two', 'S-2']);
});

test('rebind: permissions, asleep refusal, retired refusal and input validation', () => {
  const w = world();
  serving(w, w.office, HERDR);
  serving(w, w.laptop, T3);
  const a = w.create({ name: 'mover', node: w.office });
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, profile, status, session_id, observed_at)
    VALUES (?, 'thread-1', '/home/alice/t3', 'codex', 'Thread One', 'codex-work', 'idle', 'thread-1', ?)`).run(w.laptop, iso(T0));
  const other = w.model.adoptAgent(w.alice(), { node: w.laptop, instance_id: 'thread-1', space: 'personal' }).agent;

  // No manage on agent -> 403
  const viewer = w.person('viewer', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(codeOf(() => w.model.rebindAgent(viewer.caller(), a.id, { node: w.laptop, instance_id: 'thread-1' })), 'forbidden');

  // Manage on agent, NO placement on target node -> 403 (and does not leak instance existence)
  const spaceOp = w.person('space-op', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  assert.equal(codeOf(() => w.model.rebindAgent(spaceOp.caller(), a.id, { node: w.laptop, instance_id: 'thread-1' })), 'forbidden');
  assert.equal(codeOf(() => w.model.rebindAgent(spaceOp.caller(), a.id, { node: w.laptop, instance_id: 'nope' })), 'forbidden');

  // Placement on target node (as node owner), takeover: true, but NO manage on bound agent `other` (in personal space) -> 403
  const ownedLaptop = w.addNode('owned-laptop', spaceOp.id);
  serving(w, ownedLaptop, T3);
  w.model.issueGrant(spaceOp.caller(), { subject_type: 'principal', subject: { principal: w.boot.principal_id }, role: 'operator', object_type: 'node', object: { node: ownedLaptop } });
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, name, profile, status, session_id, observed_at)
    VALUES (?, 'thread-owned', '/home/alice/t3', 'codex', 'Owned Thread', 'codex-work', 'idle', 'thread-owned', ?)`).run(ownedLaptop, iso(T0));
  const personalOther = w.model.adoptAgent(w.alice(), { node: ownedLaptop, instance_id: 'thread-owned', space: 'personal' }).agent;
  assert.equal(w.db.prepare('SELECT agent_id FROM instances WHERE node_id = ? AND id = ?').get(ownedLaptop, 'thread-owned').agent_id, personalOther.id);
  assert.equal(codeOf(() => w.model.rebindAgent(spaceOp.caller(), a.id, { node: ownedLaptop, instance_id: 'thread-owned', takeover: true })), 'forbidden');

  // An operator disabling relaunch does not turn a manually adopted agent into an auto-registration.
  w.model.updateAgent(w.alice(), other.id, { relaunch_on_exit: false });
  const guarded = { node: w.laptop, instance_id: 'thread-1', takeover_registered: true, expect_cwd: '/home/alice/t3' };
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, guarded)), 'conflict');
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { ...guarded, takeover: true })), 'bad_request');
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { ...guarded, expect_cwd: 'relative' })), 'bad_request');
  assert.equal(w.model.agentRow(other.id).retired_at, null);

  // Asleep bound agent cannot be taken over -> 409
  w.db.prepare('UPDATE agents SET asleep_at = ? WHERE id = ?').run(iso(T0), other.id);
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1', takeover: true })), 'conflict');
  w.db.prepare('UPDATE agents SET asleep_at = NULL WHERE id = ?').run(other.id);

  // Asleep target agent cannot be rebound -> 409
  w.db.prepare('UPDATE agents SET asleep_at = ? WHERE id = ?').run(iso(T0), a.id);
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1', takeover: true })), 'conflict');
  w.db.prepare('UPDATE agents SET asleep_at = NULL WHERE id = ?').run(a.id);

  // Missing / invalid instance checks
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'missing' })), 'not_found');
  w.db.prepare(`INSERT INTO instances (node_id, id, cwd, kind, status, observed_at) VALUES (?, 'rel', 'relative', 'codex', 'idle', ?)`).run(w.laptop, iso(T0));
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'rel' })), 'invalid');
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop })), 'bad_request');
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1', takeover: 'yes' })), 'bad_request');
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1', extra: 1 })), 'bad_request');

  // Retired target agent cannot be rebound -> 409
  w.model.retireAgent(w.alice(), a.id);
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), a.id, { node: w.laptop, instance_id: 'thread-1', takeover: true })), 'conflict');
});

test('rebind ignores stale instance binding of an agent that moved away, and resets sleep_activity_at', () => {
  const w = world();
  serving(w, w.office, HERDR);
  serving(w, w.laptop, HERDR);
  const moved = w.create({ name: 'moved', kind: 'omp', node: w.office, profile: 'omp', cwd: '/home/alice/moved' });
  const target = w.create({ name: 'target', kind: 'omp', node: w.laptop, profile: 'omp', cwd: '/home/alice/target' });
  w.db.prepare(`INSERT INTO instances (node_id, id, uid, cwd, kind, name, status, session_id, agent_id, observed_at)
    VALUES (?, 'w1:p1', 'u1', '/home/alice/moved', 'omp', 'moved', 'idle', 'S1', ?, ?)`).run(w.office, moved.id, iso(T0));
  w.model.updateAgent(w.alice(), moved.id, { node: w.laptop });
  // A stale row left by a move on an older server.
  w.db.prepare('UPDATE instances SET agent_id = ?, released = 0 WHERE node_id = ?').run(moved.id, w.office);
  assert.equal(w.model.agentRow(moved.id).node_id, w.laptop);
  // Advance clock well past a 1h sleep threshold, then rebind `target` onto office/w1:p1 without takeover
  w.clock.ms += 2 * 3_600_000;
  w.model.touchNode(w.office); // the connection is live but the pane observation is not
  assert.equal(codeOf(() => w.model.rebindAgent(w.alice(), target.id,
    { node: w.office, instance_id: 'w1:p1', profile: 'omp', expect_cwd: '/home/alice/moved' })), 'conflict');
  const rebound = w.model.rebindAgent(w.alice(), target.id, { node: w.office, instance_id: 'w1:p1', profile: 'omp' }).agent;
  assert.equal(rebound.node_id, w.office);
  assert.equal(w.model.agentRow(moved.id).retired_at, null, 'moved agent on laptop must not be retired');
  assert.equal(w.model.agentRow(target.id).sleep_activity_at, iso(T0 + 2 * 3_600_000), 'rebind refreshes sleep activity clock');
  assert.equal(w.model.desiredFor(w.office).agents.find((x) => x.id === target.id).last_active_at, iso(T0 + 2 * 3_600_000));
});
