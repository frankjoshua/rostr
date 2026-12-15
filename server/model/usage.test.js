const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, T0 } = require('../fixture');

const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
const HOUR = 3_600_000;
const hour = (h) => new Date(T0 + h * HOUR).toISOString().replace('.000Z', 'Z'); // T0 is 12:00Z

function world() {
  const w = setup();
  const alice = w.alice();
  w.office = w.model.createNode(alice, { name: 'workstation' });
  w.laptop = w.model.createNode(alice, { name: 'laptop' });
  const agent = (o) => w.model.createAgent(alice, { kind: 'omp', profile: 'omp', ...o }).agent;
  w.cio = agent({ space: 'work', name: 'CIO', node: w.office.id, cwd: '/a/cio' });
  w.scribe = agent({ space: 'personal', name: 'scribe', node: w.office.id, cwd: '/a/scribe' });
  w.rover = agent({ space: 'personal', name: 'rover', node: w.laptop.id, cwd: '/a/rover' });
  w.u = (o = {}) => ({ agent_id: w.cio.id, session: '/s/cio.jsonl', role: 'main', name: null, model: 'sonnet', hour: hour(-1),
    input: 100, output: 10, cache_read: 1000, cache_write: 0, reasoning: 0, cost: 0.5, ...o });
  w.report = (usage, nodeId = w.office.id) => w.model.applyReport(nodeId, { instances: [], usage });
  w.rows = () => w.db.prepare('SELECT agent_id, role, name, model, hour, input, output, cost FROM usage ORDER BY agent_id, role, name, model, hour').all();
  w.frames = [];
  w.model.subscribeUsage((f) => w.frames.push(f));
  return w;
}

test('report.usage upserts full totals per key: a resend replaces, never adds; null name and model are one key', () => {
  const w = world();
  w.report([w.u(), w.u({ role: 'advisor', name: 'scribe', model: null, cost: null })]);
  w.report([w.u({ input: 150, output: 20, cost: 0.75 }), w.u({ role: 'advisor', name: 'scribe', model: null, cost: null, input: 300 })]);
  w.report([w.u({ input: 150, output: 20, cost: 0.75 })]);
  assert.deepEqual(w.rows(), [
    { agent_id: w.cio.id, role: 'advisor', name: 'scribe', model: '', hour: hour(-1), input: 300, output: 10, cost: null },
    { agent_id: w.cio.id, role: 'main', name: '', model: 'sonnet', hour: hour(-1), input: 150, output: 20, cost: 0.75 },
  ]);
  const listed = w.model.listUsage(w.alice(), { by: 'role,name,model' }).rows;
  assert.deepEqual(listed.map((r) => [r.role, r.name, r.model]), [['advisor', 'scribe', null], ['main', null, 'sonnet']]);
});

test('report.usage: only the node\'s own live agents; malformed items dropped, the rest of the report applies', () => {
  const w = world();
  w.model.retireAgent(w.alice(), w.scribe.id);
  const bad = [
    w.u({ agent_id: w.rover.id }), w.u({ agent_id: w.scribe.id }), w.u({ agent_id: 'nope' }), w.u({ role: 'boss' }),
    w.u({ session: '' }), w.u({ session: 7 }), w.u({ hour: '2026-10-06T11:30:00Z' }), w.u({ hour: 'yesterday' }),
    w.u({ input: -1 }), w.u({ output: 1.5 }), w.u({ cache_read: '3' }), w.u({ reasoning: undefined }), w.u({ cost: -0.1 }),
    w.u({ cost: '0.1' }), w.u({ name: 5 }), w.u({ model: {} }), null, 'x',
  ];
  w.model.applyReport(w.office.id, { instances: [{ id: 'w1:p1', kind: 'omp', status: 'idle', agent_id: w.cio.id }], usage: [...bad, w.u()] });
  assert.deepEqual(w.rows().map((r) => r.input), [100]);
  assert.equal(w.model.boundInstance(w.cio).id, 'w1:p1');
  w.report([w.u({ input: 999 })], w.laptop.id); // another node may not write CIO's usage
  assert.deepEqual(w.rows().map((r) => r.input), [100]);
});

test('listUsage sums buckets by the requested keys, in [from, to); default by agent over the last 24 h', () => {
  const w = world();
  w.report([
    w.u(), w.u({ hour: hour(-2), input: 50, cost: 0.25 }), w.u({ model: 'opus', input: 7, output: 3, cache_read: 0, cost: 2 }),
    w.u({ role: 'subagent', name: 'Explore', session: '/s/cio/Explore.jsonl', cost: null }),
    w.u({ hour: hour(-24), input: 1 }), w.u({ hour: hour(-25), input: 1000 }),
    w.u({ agent_id: w.scribe.id, input: 5, output: 5, cache_read: 5, cache_write: 5, reasoning: 5, cost: 0.1 }),
  ]);
  const page = w.model.listUsage(w.alice(), {});
  assert.equal(page.to, new Date(T0).toISOString());
  assert.equal(page.from, new Date(T0 - 24 * HOUR).toISOString());
  assert.deepEqual(page.by, ['agent']);
  assert.deepEqual(page.rows, [
    { agent_id: w.cio.id, agent: 'CIO', input: 100 + 50 + 7 + 100 + 1, output: 10 + 10 + 3 + 10 + 10, cache_read: 4000, cache_write: 0, reasoning: 0,
      cost: 0.5 + 0.25 + 2 + 0.5, cost_complete: false },
    { agent_id: w.scribe.id, agent: 'scribe', input: 5, output: 5, cache_read: 5, cache_write: 5, reasoning: 5, cost: 0.1, cost_complete: true },
  ]);
  const byModel = w.model.listUsage(w.alice(), { agent: 'CIO', by: 'role,model', from: hour(-1), to: hour(0) }).rows;
  assert.deepEqual(byModel.map(({ role, model, input, cost, cost_complete }) => ({ role, model, input, cost, cost_complete })), [
    { role: 'main', model: 'opus', input: 7, cost: 2, cost_complete: true },
    { role: 'main', model: 'sonnet', input: 100, cost: 0.5, cost_complete: true },
    { role: 'subagent', model: 'sonnet', input: 100, cost: 0, cost_complete: false },
  ]);
  const byHour = w.model.listUsage(w.alice(), { by: 'hour,space', from: new Date(T0 - 48 * HOUR).toISOString() }).rows;
  assert.deepEqual(byHour.map((r) => [r.hour, r.space, r.input]), [
    [hour(-25), 'work', 1000], [hour(-24), 'work', 1], [hour(-2), 'work', 50], [hour(-1), 'personal', 5], [hour(-1), 'work', 207],
  ]);
  const byNode = w.model.listUsage(w.alice(), { by: 'node,session', space: 'work', node: 'workstation' }).rows;
  assert.deepEqual(byNode.map((r) => [r.node_id, r.node, r.session, r.input]), [
    [w.office.id, 'workstation', '/s/cio.jsonl', 158], [w.office.id, 'workstation', '/s/cio/Explore.jsonl', 100],
  ]);
  assert.deepEqual(w.model.listUsage(w.alice(), { node: w.laptop.id }).rows, []);
});

test('usage pages keep the first window and order across tied names, missing labels and changing page sizes', () => {
  const w = world();
  const other = w.model.createAgent(w.alice(), { space: 'personal', name: 'CIO', node: w.office.id, cwd: '/other', kind: 'omp', profile: 'omp' }).agent;
  w.report([w.u({ model: null }), w.u({ agent_id: other.id, model: null }), w.u(), w.u({ hour: hour(-2), cost: null }),
    w.u({ name: 'Explore' }), w.u({ agent_id: w.scribe.id }), w.u({ hour: hour(0), name: 'later' })]);
  const query = { by: 'name,model,agent' };
  const list = (q) => w.model.listUsage(w.alice(), { ...query, ...q });
  const all = list({});
  assert.equal(Object.hasOwn(all, 'next'), false);
  const first = list({ limit: 1 });
  assert.equal(typeof first.next, 'string');
  w.clock.ms += 2 * HOUR;
  const second = list({ limit: 2, cursor: first.next });
  assert.equal(typeof second.next, 'string');
  const last = list({ limit: 2, cursor: second.next });
  assert.equal(last.next, null);
  assert.deepEqual([last.from, last.to], [all.from, all.to]);
  const rows = [...first.rows, ...second.rows, ...last.rows];
  assert.deepEqual(rows, all.rows);
  assert.deepEqual(rows.slice(0, 2).map((r) => r.agent_id), [other.id, w.cio.id].sort());
  assert.deepEqual(rows.map((r) => [r.name, r.model, r.input, r.cost_complete]), [
    [null, null, 100, true], [null, null, 100, true], [null, 'sonnet', 200, false], [null, 'sonnet', 100, true], ['Explore', 'sonnet', 100, true],
  ]);
});

test('usage cursors reject malformed values, changed queries and other principals; grants are checked anew', () => {
  const w = world();
  w.report([w.u(), w.u({ agent_id: w.scribe.id })]);
  const bob = w.person('bob', [{ role: 'viewer', object_type: 'space', object: { space: 'work' } }]);
  const { grant } = w.model.issueGrant(w.alice(), { subject_type: 'principal', subject: { principal: bob.id },
    role: 'viewer', object_type: 'space', object: { space: 'personal' } });
  const list = (q) => w.model.listUsage(bob.caller(), q);
  const { next: cursor } = list({ limit: 1 });
  assert.deepEqual(list({ limit: 1, cursor }).rows.map((r) => r.agent), ['scribe']);
  for (const limit of ['', '1.5', 'NaN', '1e3', 0, -1, 10_001]) assert.equal(codeOf(() => list({ limit })), 'bad_request');
  assert.equal(codeOf(() => list({ cursor })), 'bad_request');
  for (const change of [{ cursor: '' }, { cursor: 'not-valid' }, { cursor: cursor.slice(1) }, { cursor: `${cursor}!` },
    { by: 'model' }, { space: 'personal' }, { agent: 'CIO' }, { node: 'laptop' }, { from: hour(-1) }, { to: hour(1) }]) {
    assert.equal(codeOf(() => list({ limit: 1, cursor, ...change })), 'bad_request');
  }
  assert.equal(codeOf(() => w.model.listUsage(w.alice(), { limit: 1, cursor })), 'bad_request');
  w.model.revokeGrant(w.alice(), grant.id);
  assert.deepEqual(list({ limit: 1, cursor }).rows, []);
});

test('usage pages keep space and reporting node filters even when those keys are not in the grouping', () => {
  const w = world();
  w.report([w.u({ session: 'a' }), w.u({ session: 'c' }), w.u({ agent_id: w.scribe.id, session: 'b' })]);
  w.report([w.u({ agent_id: w.rover.id, session: 'd' })], w.laptop.id);
  for (const [filter, expected] of [[{ space: 'work' }, ['c']], [{ node: 'workstation' }, ['b', 'c']], [{ agent: 'CIO' }, ['c']]]) {
    const query = { ...filter, by: 'session', limit: 1 };
    const { next } = w.model.listUsage(w.alice(), query);
    const page = w.model.listUsage(w.alice(), { ...query, limit: 10, cursor: next });
    assert.deepEqual(page.rows.map((r) => r.session), expected);
    assert.equal(page.next, null);
  }
});

test('listUsage rejects a bad window or grouping; unknown space and agent are not_found', () => {
  const w = world();
  const a = w.alice();
  assert.equal(codeOf(() => w.model.listUsage(a, { by: 'agent,colour' })), 'bad_request');
  assert.equal(codeOf(() => w.model.listUsage(a, { by: ',' })), 'bad_request');
  assert.equal(codeOf(() => w.model.listUsage(a, { from: 'last week' })), 'bad_request');
  assert.equal(codeOf(() => w.model.listUsage(a, { from: hour(0), to: hour(-1) })), 'bad_request');
  assert.equal(codeOf(() => w.model.listUsage(a, { space: 'nope' })), 'not_found');
  assert.equal(codeOf(() => w.model.listUsage(a, { agent: 'nobody' })), 'not_found');
});

test('listUsage shows only agents the caller may see, retired ones included', () => {
  const w = world();
  w.report([w.u(), w.u({ agent_id: w.scribe.id })]);
  w.model.retireAgent(w.alice(), w.scribe.id);
  const bob = w.person('bob', [{ role: 'viewer', object_type: 'agent', object: { agent: w.cio.id } }]);
  const stranger = w.person('stranger');
  assert.deepEqual(w.model.listUsage(w.alice(), {}).rows.map((r) => r.agent), ['CIO', 'scribe']);
  assert.deepEqual(w.model.listUsage(bob.caller(), { by: 'space' }).rows.map((r) => [r.space, r.input]), [['work', 100]]);
  assert.deepEqual(w.model.listUsage(stranger.caller(), {}).rows, []);
  assert.equal(codeOf(() => w.model.listUsage(stranger.caller(), { agent: w.cio.id })), 'not_found');
});

test('a report that changes usage publishes per-agent deltas after commit; a resend publishes nothing', () => {
  const w = world();
  w.report([w.u(), w.u({ model: 'opus', input: 1, output: 1, cache_read: 0, cost: null }), w.u({ agent_id: w.scribe.id, cost: 0.25 })]);
  w.report([w.u({ input: 130, reasoning: 4, cost: 0.75 }), w.u({ model: 'opus', input: 1, output: 1, cache_read: 0, cost: null }), w.u({ agent_id: w.scribe.id, cost: 0.25 })]);
  w.report([w.u({ input: 130, reasoning: 4, cost: 0.75 })]);
  w.report([]);
  const delta = (agent, o) => ({ agent_id: agent.id, space_id: agent.space_id, input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0, ...o });
  assert.deepEqual(w.frames, [
    { node_id: w.office.id, agents: [delta(w.cio, { input: 101, output: 11, cache_read: 1000, cost: 0.5 }), delta(w.scribe, { input: 100, output: 10, cache_read: 1000, cost: 0.25 })] },
    { node_id: w.office.id, agents: [delta(w.cio, { input: 30, reasoning: 4, cost: 0.25 })] },
  ]);
  const bob = w.person('bob', [{ role: 'viewer', object_type: 'space', object: { space: 'personal' } }]);
  assert.deepEqual(w.model.usageFrameFor(bob.caller(), w.frames[0]), { node_id: w.office.id, agents: [w.frames[0].agents[1]] });
  assert.equal(w.model.usageFrameFor(bob.caller(), w.frames[1]), null);
});

test('pruneUsage drops buckets older than the retention, keeps the rest', () => {
  const w = world();
  w.report([w.u({ hour: hour(-24 * 400 - 1) }), w.u({ hour: hour(-24 * 400) }), w.u()]);
  assert.equal(w.model.pruneUsage(400), 1);
  assert.deepEqual(w.rows().map((r) => r.hour), [hour(-24 * 400), hour(-1)]);
});

test('metrics: usage totals per space, agent name and role over every retained row', () => {
  const w = world();
  w.report([w.u(), w.u({ hour: hour(-24 * 30), cost: null }), w.u({ role: 'helper', name: 'title', input: 2, output: 1, cache_read: 0, cost: 0.01 }),
    w.u({ agent_id: w.scribe.id, reasoning: 3 })]);
  assert.deepEqual(w.model.metrics().usage, [
    { space: 'personal', agent: 'scribe', role: 'main', input: 100, output: 10, cache_read: 1000, cache_write: 0, reasoning: 3, cost: 0.5 },
    { space: 'work', agent: 'CIO', role: 'helper', input: 2, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0.01 },
    { space: 'work', agent: 'CIO', role: 'main', input: 200, output: 20, cache_read: 2000, cache_write: 0, reasoning: 0, cost: 0.5 },
  ]);
});

test('report.usage: a count above 2^40 is malformed, so no sum of buckets can overflow', () => {
  const w = world();
  w.report([w.u({ input: 2 ** 40 }), w.u({ model: 'opus', output: 2 ** 40 + 1 }), w.u({ model: 'haiku', cache_read: Number.MAX_SAFE_INTEGER })]);
  assert.deepEqual(w.rows().map((r) => [r.model, r.input]), [['sonnet', 2 ** 40]]);
});

test('listUsage answers at most 10000 groups and says how to narrow; hidden agents and agents sharing a group do not count', () => {
  const w = world();
  const sessions = (from, to) => Array.from({ length: to - from }, (_, i) => w.u({ session: `/s/${from + i}.jsonl`, input: 1, output: 0, cache_read: 0, cost: 0 }));
  w.report([...sessions(0, 10_000), w.u({ agent_id: w.scribe.id, session: '/s/0.jsonl' })]);
  const page = w.model.listUsage(w.alice(), { by: 'session' });
  assert.equal(page.rows.length, 10_000);                                    // CIO and scribe share /s/0.jsonl: one group
  assert.deepEqual([page.rows[0].session, page.rows[0].input], ['/s/0.jsonl', 101]);
  w.report(sessions(10_000, 10_001));
  let err;
  try { w.model.listUsage(w.alice(), { by: 'session' }); } catch (e) { err = e; }
  // a code of its own: the request is well formed, so a client can tell this from a mistake and ask for less
  assert.deepEqual([err.code, err.extra], ['too_many_rows', { limit: 10_000 }]);
  assert.match(err.detail, /more than 10000 rows.*from.*to.*space.*agent.*node.*fewer keys/);
  assert.equal(codeOf(() => w.model.listUsage(w.alice(), { by: 'session,agent,space,node' })), 'too_many_rows');
  assert.equal(codeOf(() => w.model.listUsage(w.alice(), { by: 'session,cost' })), 'bad_request');
  assert.deepEqual(w.model.listUsage(w.alice(), { by: 'role,space,node' }).rows.map((r) => [r.space, r.node, r.input]),
    [['personal', 'workstation', 100], ['work', 'workstation', 10_001]]);
  assert.equal(w.model.listUsage(w.alice(), { by: 'session', space: 'personal' }).rows.length, 1);
  const bob = w.person('bob', [{ role: 'viewer', object_type: 'agent', object: { agent: w.scribe.id } }]);
  assert.deepEqual(w.model.listUsage(bob.caller(), { by: 'session' }).rows.map((r) => [r.session, r.input]), [['/s/0.jsonl', 100]]);
});

test('metrics: usage totals are read once a minute at most; in between a scrape gets the last ones', () => {
  const w = world();
  const input = () => w.model.metrics().usage.map((u) => u.input);
  assert.deepEqual(input(), []);
  w.report([w.u()]);
  assert.deepEqual(input(), [100]);                                          // nothing to reuse while there is no usage
  w.report([w.u({ input: 150 })]);
  w.clock.ms += 59_000;
  assert.deepEqual(input(), [100]);
  w.clock.ms += 1_000;
  assert.deepEqual(input(), [150]);
});
