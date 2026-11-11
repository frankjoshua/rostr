const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./fixture');
const { createApp } = require('./app');

test('schedule HTTP operations, hidden-target filters and live/replayed SSE are space-scoped and safe', async (t) => {
  const w = setup();
  const node = w.addNode('workstation');
  const agent = (name, space) => w.model.createAgent(w.alice(), { space, name, kind: 'omp', node, profile: 'omp', cwd: '/app' }).agent;
  const visible = agent('reviewer', 'work'), hidden = agent('private', 'personal');
  const viewer = w.person('viewer', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const outsider = w.person('outsider');
  const server = createApp({ db: w.db, model: w.model });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); w.db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, body, token = w.boot.token) {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const ac = new AbortController();
  t.after(() => ac.abort());
  const stream = await fetch(base + '/v1/stream', { headers: { authorization: `Bearer ${viewer.token}` }, signal: ac.signal });
  const reader = stream.body.getReader();
  let text = '';
  async function until(type) {
    while (!text.includes(`event: ${type}\n`)) {
      const result = await Promise.race([reader.read(), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('missing schedule SSE event')), 3000); timer.unref(); })]);
      text += Buffer.from(result.value).toString();
    }
  }
  const input = { space: 'work', name: 'Review', source: { kind: 'cron', key: 'job', location: { kind: 'external', label: 'Service' }, locator: { safe: 'projection' } }, definition: { native: '0 * * * *' }, execution: { agent_ids: [visible.id, hidden.id] }, metadata: { private_event_data: 'not an event field' } };
  const created = await call('POST', '/v1/schedules', input);
  assert.equal(created.status, 201);
  const id = created.body.schedule.id;
  await until('schedule_created');
  const detail = await call('GET', `/v1/schedules/${id}`, undefined, viewer.token);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.schedule.execution.agent_ids, [visible.id]);
  assert.equal(detail.body.schedule.hidden_agent_count, 1);
  assert.ok(!JSON.stringify(detail.body).includes(hidden.id));
  assert.equal((await call('GET', `/v1/schedules/${id}`, undefined, outsider.token)).status, 404);
  assert.deepEqual((await call('GET', '/v1/schedules', undefined, outsider.token)).body, { schedules: [] });
  assert.equal((await call('PATCH', `/v1/schedules/${id}`, { enabled: true }, viewer.token)).status, 403);
  assert.equal((await call('POST', '/v1/schedules', input)).status, 409);
  assert.equal((await call('GET', '/v1/schedules?freshness=bad')).status, 400);
  for (const ref of [hidden.id, 'missing']) {
    const filtered = await call('GET', `/v1/schedules?agent=${ref}`, undefined, viewer.token);
    assert.equal(filtered.status, 404);
    assert.ok(!JSON.stringify(filtered.body).includes(ref));
  }
  assert.equal((await call('GET', `/v1/schedules?agent=${visible.name}&location=Service&source=cron&space=work`, undefined, viewer.token)).body.schedules.length, 1);
  const updated = await call('PATCH', `/v1/schedules/${id}`, { definition: { summary: 'Updated' }, metadata: { replacement: true } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.schedule.definition.native, '0 * * * *');
  await until('schedule_changed');
  assert.ok(!text.includes(hidden.id));
  assert.ok(!text.includes('private_event_data'));
  assert.ok(!text.includes('0 * * * *'));
  const page = await call('GET', '/v1/events?since=0&limit=1000', undefined, viewer.token);
  const events = page.body.events.filter((e) => e.type.startsWith('schedule_'));
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e.node_id === null && e.agent_id === null));
  assert.ok(!JSON.stringify(events).includes(hidden.id));
  ac.abort();
  const replayAbort = new AbortController(); t.after(() => replayAbort.abort());
  const replay = await fetch(base + '/v1/stream?since=0', { headers: { authorization: `Bearer ${viewer.token}` }, signal: replayAbort.signal });
  const replayReader = replay.body.getReader(); let replayText = '';
  while (!replayText.includes(`id: ${events.at(-1).seq}\n`)) replayText += Buffer.from((await replayReader.read()).value).toString();
  assert.ok(!replayText.includes(hidden.id));
  assert.ok(replayText.includes('event: schedule_changed\n'));
  replayAbort.abort();
  const remove = (token) => fetch(`${base}/v1/schedules/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  assert.equal((await remove(viewer.token)).status, 403);
  assert.equal((await remove(outsider.token)).status, 404);
  const removed = await remove(w.boot.token);
  assert.deepEqual([removed.status, await removed.text()], [204, '']);
  assert.equal((await call('GET', `/v1/schedules/${id}`)).status, 404);
  const [last] = (await call('GET', '/v1/events?order=desc&limit=1', undefined, viewer.token)).body.events;
  assert.deepEqual([last.type, last.agent_id, last.node_id, last.data], ['schedule_removed', null, null, { schedule_id: id, name: 'Review' }]);
});
