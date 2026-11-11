const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, T0 } = require('../fixture');
const { openDb } = require('../db');
const { createModel } = require('./index');
const { resolvePrincipal } = require('../auth');
const iso = (ms) => new Date(ms).toISOString();
const code = (fn, expected) => assert.throws(fn, (e) => e.code === expected);
function world() {
  const w = setup();
  w.body = (o = {}) => ({ space: 'work', name: 'Review', source: { kind: 'cron', key: 'review', location: { kind: 'external', label: 'Native service', ref: 'example.net' } }, ...o });
  w.create = (o = {}) => w.model.createSchedule(w.alice(), w.body(o)).schedule;
  w.edit = (id, body, caller = w.alice()) => w.model.updateSchedule(caller, id, body).schedule;
  w.get = (id, caller = w.alice()) => w.model.getSchedule(caller, id).schedule;
  w.events = () => w.model.eventsAfter(0, { limit: 1000 }).filter((e) => e.type.startsWith('schedule_'));
  w.agent = (name, space = 'work') => w.model.createAgent(w.alice(), { name, space, kind: 'omp', node: w.node ||= w.addNode('workstation'), profile: 'omp', cwd: '/home/alice/app' }).agent;
  return w;
}
test('schedule defaults are unknown, independent of agents and nodes; safe create event', () => {
  const w = world(), s = w.create();
  assert.equal(s.space_slug, 'work');
  assert.equal(s.enabled, null);
  assert.equal(s.observation, null);
  assert.equal(s.freshness, 'unknown');
  assert.deepEqual(s.definition, { native: null, timezone: null, summary: '' });
  assert.deepEqual(s.execution, { placement: { kind: 'unknown', label: 'Unknown' }, agent_ids: [] });
  assert.deepEqual(s.agents, []);
  assert.equal(s.hidden_agent_count, 0);
  assert.deepEqual(s.metadata, {});
  assert.equal(s.created_by, w.boot.principal_id);
  assert.equal(s.updated_at, iso(T0));
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM agents').get().n, 0);
  const [event] = w.events();
  assert.deepEqual(event.data, { schedule_id: s.id, name: s.name });
  assert.equal(event.node_id, null);
  assert.equal(event.agent_id, null);
  code(() => w.model.getSchedule(w.alice(), s.name), 'not_found');
});
test('plural targets resolve visible refs, retain retired targets and mask hidden targets', () => {
  const w = world(), a = w.agent('reviewer'), b = w.agent('private', 'personal');
  const s = w.create({ execution: { agent_ids: [a.name, b.id, a.id] } });
  assert.deepEqual(s.execution.agent_ids, [a.id, b.id]);
  w.model.retireAgent(w.alice(), b.id);
  const viewer = w.person('viewer', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const v = w.get(s.id, viewer.caller());
  assert.deepEqual(v.execution.agent_ids, [a.id]);
  assert.deepEqual(v.agents, [{ id: a.id, name: a.name, space_slug: 'work', retired: false }]);
  assert.equal(v.hidden_agent_count, 1);
  assert.ok(!JSON.stringify(v).includes(b.id));
  assert.equal(w.get(s.id).agents[1].retired, true);
  assert.deepEqual(w.model.listSchedules(viewer.caller(), { agent: a.name }).schedules.map((x) => x.id), [s.id]);
  for (const ref of [b.id, b.name, 'missing']) {
    assert.throws(() => w.model.listSchedules(viewer.caller(), { agent: ref }), (e) => e.code === 'not_found' && !e.detail.includes(ref));
  }
  const op = w.person('operator', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  const desired = w.model.desiredFor(w.node);
  w.edit(s.id, { metadata: { safe: true }, execution: { placement: { kind: 'pool', label: 'Workers' } } }, op.caller());
  assert.deepEqual(w.get(s.id).execution.agent_ids, [a.id, b.id]);
  assert.deepEqual(w.model.desiredFor(w.node), desired);
  assert.deepEqual(w.model.listSchedules(w.alice(), { location: 'Workers' }).schedules, []);
  assert.throws(() => w.edit(s.id, { execution: { agent_ids: [b.id] } }, op.caller()), (e) => e.code === 'not_found' && !e.detail.includes(b.id));
  for (const event of w.model.visibleEvents(viewer.caller(), { limit: 1000 }).events.filter((e) => e.type.startsWith('schedule_'))) {
    assert.ok(!JSON.stringify(event).includes(b.id));
    assert.equal(event.agent_id, null);
    assert.equal(event.node_id, null);
    assert.deepEqual(Object.keys(event.data).sort(), event.type === 'schedule_created' ? ['name', 'schedule_id'] : ['fields', 'name', 'schedule_id']);
  }
  w.edit(s.id, { execution: { agent_ids: [] } });
  assert.deepEqual(w.get(s.id).agents, []);
});
test('permissions use only space grants, moves require both spaces and refresh both audiences', () => {
  const w = world(), a = w.agent('reviewer'), s = w.create();
  const viewer = w.person('viewer', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const nodeOp = w.person('node-op', [{ role: 'operator', object_type: 'node', object: { node: w.node } }, { role: 'operator', object_type: 'agent', object: { agent: a.id } }]);
  assert.deepEqual(w.model.listSchedules(nodeOp.caller()).schedules, []);
  assert.deepEqual(w.model.visibleEvents(nodeOp.caller(), { limit: 1000 }).events.filter((e) => e.type.startsWith('schedule_')), []);
  code(() => w.model.createSchedule(nodeOp.caller(), w.body()), 'forbidden');
  code(() => w.get(s.id, nodeOp.caller()), 'not_found');
  code(() => w.edit(s.id, {}, nodeOp.caller()), 'not_found');
  code(() => w.edit(s.id, {}, viewer.caller()), 'forbidden');
  code(() => w.model.createSchedule(viewer.caller(), w.body()), 'forbidden');
  const op = w.person('operator', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  code(() => w.edit(s.id, { space: 'personal' }, op.caller()), 'forbidden');
  const moved = w.edit(s.id, { space: 'personal', name: 'Personal audit' });
  assert.equal(moved.space_slug, 'personal');
  assert.deepEqual(w.events().slice(-2).map((e) => e.space_id).sort(), [s.space_id, moved.space_id].sort());
  const oldAudienceEvents = w.model.visibleEvents(viewer.caller(), { limit: 1000 }).events.filter((e) => e.type === 'schedule_changed');
  assert.equal(oldAudienceEvents.length, 1);
  assert.equal(oldAudienceEvents[0].data.name, s.name);
  assert.equal(w.events().findLast((e) => e.space_id === moved.space_id).data.name, moved.name);
  code(() => w.get(s.id, viewer.caller()), 'not_found');
  const located = w.model.createSchedule(op.caller(), w.body({ source: { kind: 'systemd', key: 'timer', location: { kind: 'node', node_id: w.node } } })).schedule;
  assert.equal(located.source.location.label, 'workstation');
});
test('nested PATCH merges fields but locator, metadata and observation are opaque replacement; no-op emits nothing', () => {
  const w = world(), a = w.agent('reviewer');
  const s = w.create({ source: { ...w.body().source, locator: { old: 1 } }, definition: { native: '0 * * * *', timezone: 'UTC', summary: 'Hourly' }, metadata: { nested: { old: 1 }, array: [1] }, execution: { agent_ids: [a.id] }, observation: { observed_at: iso(T0), running_count: 2 } });
  w.clock.ms += 1000;
  const next = w.edit(s.id, { source: { locator: { next: 2 } }, definition: { summary: 'New' }, metadata: { nested: { next: 2 } }, execution: { placement: { kind: 'external', label: 'Elsewhere' } } });
  assert.equal(next.source.key, s.source.key);
  assert.deepEqual(next.source.locator, { next: 2 });
  assert.deepEqual(next.definition, { native: '0 * * * *', timezone: 'UTC', summary: 'New' });
  assert.deepEqual(next.execution.agent_ids, [a.id]);
  assert.deepEqual(next.observation, s.observation);
  assert.deepEqual(next.metadata, { nested: { next: 2 } });
  const before = w.events().length;
  assert.deepEqual(w.edit(s.id, next), next);
  assert.equal(w.events().length, before);
  assert.equal(w.edit(s.id, { observation: { observed_at: iso(T0 + 1000) } }).observation.running_count, null);
  assert.equal(w.edit(s.id, { observation: null }).observation, null);
});
test('enabled, running, last outcome, next timestamp and expiry remain independent across outages', () => {
  const w = world(), node = w.addNode('workstation');
  const observation = { observed_at: '2026-10-06T14:00:00+02:00', fresh_until: iso(T0 + 1000), running_count: 3, next_run_at: iso(T0 - 1000), last_run: { started_at: iso(T0 - 2000), finished_at: iso(T0 - 1000), outcome: 'failed', exit_code: 0, location: { kind: 'node', node_id: node } } };
  const s = w.create({ enabled: false, observation, source: { kind: 'cron', key: 'review', location: { kind: 'node', node_id: node } } });
  assert.equal(s.observation.observed_at, iso(T0));
  assert.equal(s.freshness, 'fresh');
  w.clock.ms += 1000;
  const stale = w.get(s.id);
  assert.equal(stale.freshness, 'stale');
  assert.deepEqual(stale.observation, s.observation);
  assert.equal(stale.enabled, false);
  assert.equal(w.events().length, 1);
  assert.equal(w.model.listSchedules(w.alice(), { freshness: 'stale' }).schedules.length, 1);
  assert.equal(w.edit(s.id, { enabled: true }).observation.running_count, 3);
  assert.equal(w.edit(s.id, { observation: { observed_at: iso(T0) } }).freshness, 'unknown');
  assert.equal(w.model.listSchedules(w.alice(), { freshness: 'unknown' }).schedules.length, 1);
});
test('identity is space, scheduler, authority and native key, not labels, placement or locator', () => {
  const w = world(), s = w.create();
  code(() => w.create({ name: 'Another' }), 'conflict');
  code(() => w.create({ source: { ...s.source, location: { ...s.source.location, label: 'Renamed' }, locator: { line: 3 } } }), 'conflict');
  assert.equal(w.edit(s.id, { source: { location: { ...s.source.location, label: 'Renamed' } }, execution: { placement: { kind: 'pool', label: 'Workers' } } }).id, s.id);
  const other = w.create({ source: { ...s.source, key: 'other' } });
  code(() => w.edit(other.id, { source: { key: s.source.key } }), 'conflict');
  assert.equal(w.get(other.id).source.key, 'other');
  w.create({ space: 'personal' });
  w.create({ source: { ...s.source, kind: 'systemd' } });
  w.create({ source: { ...s.source, location: { kind: 'pool', label: 'Other' } } });
  assert.equal(w.model.listSchedules(w.alice(), { source: 'cron', location: 'example.net', space: 'work' }).schedules.length, 2);
});
test('malformed source, location, states, timestamps and opaque objects fail atomically', () => {
  const w = world();
  const cases = [
    { source: null }, { source: { kind: 'Cron', key: 'x', location: { kind: 'unknown' } } },
    { source: { kind: 'cron', key: '', location: { kind: 'unknown' } } },
    { source: { ...w.body().source, locator: null } },
    { source: { ...w.body().source, key: 'x'.repeat(513) } },
    { source: { kind: 'cron', key: 'x', location: { kind: 'external' } } },
    { source: { kind: 'cron', key: 'x', location: { kind: 'node', node_id: 'missing' } } },
    { enabled: 1 }, { enabled: 'running' }, { definition: { command: 'secret' } },
    { metadata: [] }, { execution: { agent_ids: 'reviewer' } }, { execution: { placement: null } },
    { observation: {} }, { observation: { observed_at: 'today' } },
    { observation: { observed_at: '2026-02-30T00:00:00Z' } },
    { observation: { observed_at: '2026-10-06' } },
    { observation: { observed_at: '2026-10-06T24:00:00Z' } },
    { observation: { observed_at: '2026-10-06T12:00:00+24:00' } },
    { observation: { observed_at: iso(T0), fresh_until: iso(T0 - 1) } },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2'].map((running_count) => ({ observation: { observed_at: iso(T0), running_count } })),
    { observation: { observed_at: iso(T0), next_run_at: 'tomorrow' } },
    { observation: { observed_at: iso(T0), last_run: { outcome: 'running' } } },
    { observation: { observed_at: iso(T0), last_run: { exit_code: 0.5 } } },
    { observation: { observed_at: iso(T0), last_run: { started_at: iso(T0), finished_at: iso(T0 - 1) } } },
    { observation: { observed_at: iso(T0), raw_config: {} } },
  ];
  for (const patch of cases) assert.throws(() => w.create(patch), (e) => ['bad_request', 'not_found'].includes(e.code), JSON.stringify(patch));
  assert.equal(w.events().length, 0);
  code(() => w.model.listSchedules(w.alice(), { freshness: 'running' }), 'bad_request');
  const s = w.create({ source: { kind: 'custom-source', key: 'job', location: { kind: 'unknown' } } });
  code(() => w.edit(s.id, { observation: { observed_at: iso(T0), running_count: -1 } }), 'bad_request');
  assert.equal(w.get(s.id).observation, null);
});
test('ambiguous target names reveal only visible candidates; repeated names and retired ids remain usable by id', () => {
  const w = world(), a = w.agent('twin'), b = w.agent('twin', 'personal');
  code(() => w.create({ execution: { agent_ids: ['twin'] } }), 'ambiguous');
  const viewer = w.person('operator', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  const s = w.model.createSchedule(viewer.caller(), w.body({ execution: { agent_ids: ['twin'] } })).schedule;
  assert.deepEqual(s.execution.agent_ids, [a.id]);
  w.model.retireAgent(w.alice(), b.id);
  assert.deepEqual(w.edit(s.id, { execution: { agent_ids: [a.id, b.id] } }).execution.agent_ids, [a.id, b.id]);
});
test('remove: operators on the space delete a record and its agent associations; safe event; the identity is free again', () => {
  const w = world(), a = w.agent('reviewer'), s = w.create({ execution: { agent_ids: [a.id] } });
  const viewer = w.person('viewer', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const outsider = w.person('outsider', [{ role: 'operator', object_type: 'space', object: { space: 'personal' } }]);
  const op = w.person('op', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  code(() => w.model.removeSchedule(viewer.caller(), s.id), 'forbidden');
  code(() => w.model.removeSchedule(outsider.caller(), s.id), 'not_found');
  code(() => w.model.removeSchedule(w.alice(), 'missing'), 'not_found');
  assert.equal(w.get(s.id).id, s.id);
  assert.equal(w.model.removeSchedule(op.caller(), s.id), undefined);
  code(() => w.get(s.id), 'not_found');
  code(() => w.model.removeSchedule(op.caller(), s.id), 'not_found');
  assert.deepEqual(w.model.listSchedules(w.alice()).schedules, []);
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM schedule_agents').get().n, 0);
  assert.equal(w.model.getAgent(w.alice(), a.id).agent.name, 'reviewer');   // the agent itself is untouched
  const event = w.events().at(-1);
  assert.deepEqual([event.type, event.space_id, event.agent_id, event.node_id, event.actor_id, event.data],
    ['schedule_removed', s.space_id, null, null, op.id, { schedule_id: s.id, name: s.name }]);
  assert.deepEqual(w.model.visibleEvents(viewer.caller(), { limit: 1000 }).events.filter((e) => e.type === 'schedule_removed').map((e) => e.data.schedule_id), [s.id]);
  assert.notEqual(w.create().id, s.id);                                      // the same native job can be registered again
});
test('new tables migrate an existing database and preserve records, associations and identity across reopen', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-schedules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'registry.db');
  let db = openDb(file), model = createModel(db, { clock: () => T0 });
  const boot = model.init({ owner: 'alice', spaces: [{ slug: 'work', name: 'Work' }] });
  db.exec('DROP TABLE schedule_agents; DROP TABLE schedules;');
  db.close();
  db = openDb(file); model = createModel(db, { clock: () => T0 });
  const caller = () => resolvePrincipal({ headers: { authorization: `Bearer ${boot.token}` }, socket: {} }, db, { clock: () => T0 });
  const node = model.createNode(caller(), { name: 'workstation' });
  const agent = model.createAgent(caller(), { space: 'work', name: 'reviewer', kind: 'omp', node: node.id, profile: 'omp', cwd: '/app' }).agent;
  const body = { space: 'work', name: 'Review', source: { kind: 'cron', key: 'job', location: { kind: 'external', label: 'Service' } }, execution: { agent_ids: [agent.id] }, metadata: { nested: [{ safe: true }] } };
  const s = model.createSchedule(caller(), body).schedule;
  db.close(); db = openDb(file); model = createModel(db, { clock: () => T0 });
  assert.deepEqual(model.getSchedule(caller(), s.id).schedule, s);
  code(() => model.createSchedule(caller(), body), 'conflict');
  assert.equal(model.eventsAfter().filter((e) => e.type === 'schedule_created').length, 1);
  db.close();
});
