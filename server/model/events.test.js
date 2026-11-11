const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../fixture');

test('tx: events reach subscribers only after commit; a throw rolls back and emits nothing', () => {
  const { model, db } = setup();
  const seen = [];
  model.subscribe((e) => seen.push(e.type));
  assert.throws(() => model.tx(() => { model.append({ type: 'x', actor_id: 'p' }); throw new Error('boom'); }), /boom/);
  assert.deepEqual(seen, []);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'x'").get().n, 0);
  model.tx(() => { model.append({ type: 'y', actor_id: 'p' }); assert.deepEqual(seen, []); });
  assert.deepEqual(seen, ['y']);
  assert.throws(() => model.append({ type: 'z', actor_id: 'p' }), /outside tx/);
});

test('eventsAfter: seq order, filters, limit; data parsed', () => {
  const { model, space } = setup();
  model.tx(() => {
    model.append({ type: 'a', actor_id: 'p', space_id: space.personal, data: { n: 1 } });
    model.append({ type: 'b', actor_id: 'p', agent_id: 'ag' });
  });
  const all = model.eventsAfter(0);
  assert.deepEqual(all.slice(-2).map((e) => e.type), ['a', 'b']);
  assert.ok(all.every((e, i) => i === 0 || e.seq > all[i - 1].seq));
  assert.deepEqual(model.eventsAfter(0, { agent_id: 'ag' }).map((e) => e.type), ['b']);
  assert.deepEqual(model.eventsAfter(0, { space_id: space.personal }).filter((e) => e.type === 'a')[0].data, { n: 1 });
  assert.equal(model.eventsAfter(0, { limit: 2 }).length, 2);
});

test('eventsAfter: desc reads newest first; space and agent filters combine in either order', () => {
  const { model, space } = setup();
  model.tx(() => {
    model.append({ type: 'a', actor_id: 'p', space_id: space.work, agent_id: 'ag' });
    model.append({ type: 'b', actor_id: 'p', space_id: space.personal, agent_id: 'ag' });
    model.append({ type: 'c', actor_id: 'p', space_id: space.work, agent_id: 'other' });
    model.append({ type: 'd', actor_id: 'p', space_id: space.work, agent_id: 'ag' });
  });
  const types = (...args) => model.eventsAfter(...args).map((e) => e.type);
  assert.deepEqual(types(0, { agent_id: 'ag', desc: true }), ['d', 'b', 'a']);
  assert.deepEqual(types(0, { agent_id: 'ag', space_id: space.work }), ['a', 'd']);
  assert.deepEqual(types(0, { agent_id: 'ag', space_id: space.work, desc: true, limit: 1 }), ['d']);
  assert.deepEqual(types(0, { space_id: space.personal, desc: true }).slice(0, 1), ['b']);
  const [newest, second] = model.eventsAfter(0, { desc: true, limit: 2 });
  assert.deepEqual([newest.type, second.type], ['d', 'c']);
  assert.deepEqual(types(second.seq, { desc: true }), ['d']);                   // since still bounds the page from below
});

test('retention: pruneEvents drops events older than the window', () => {
  const { model, clock, db } = setup();
  const total = db.prepare('SELECT COUNT(*) n FROM events').get().n;
  clock.ms += 91 * 86_400_000;
  model.tx(() => model.append({ type: 'recent', actor_id: 'p' }));
  assert.equal(model.pruneEvents(90), total);
  assert.deepEqual(db.prepare('SELECT type FROM events').all().map((e) => e.type), ['recent']);
  assert.equal(model.pruneEvents(90), 0);
});
