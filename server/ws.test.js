const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { openDb } = require('./db');
const { createModel } = require('./model');
const { createApp } = require('./app');
const { attachNodeHub } = require('./ws');
const { resolvePrincipal } = require('./auth');

async function start({ pingMs, clock } = {}) {
  const db = openDb(':memory:');
  const model = createModel(db, { clock });
  const boot = model.init({ owner: 'alice', spaces: [{ slug: 'work', name: 'Work' }] });
  const server = createApp({ db, model });
  const hub = attachNodeHub(server, { model, auth: (req) => resolvePrincipal(req, db), pingMs });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${boot.token}`, 'content-type': 'application/json' } });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const office = (await call('POST', '/v1/nodes', { name: 'workstation', ssh_target: 'alice@workstation' })).body;
  const laptop = (await call('POST', '/v1/nodes', { name: 'laptop' })).body;
  const stop = () => { hub.close(); server.closeAllConnections(); server.close(); };
  return { db, model, boot, server, base, call, office, laptop, stop, url: `${base.replace('http', 'ws')}/v1/node` };
}

// A node-side client that queues frames so a test can await the next one of a type.
function connect(url, token, opts = {}) {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, ...opts });
  const frames = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    const i = waiters.findIndex((w) => w.type === f.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(f); else frames.push(f);
  });
  const next = (type, ms = 2000) => {
    const i = frames.findIndex((f) => f.type === type);
    if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { type, resolve };
      waiters.push(w);
      setTimeout(() => { if (waiters.includes(w)) { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`no ${type} frame within ${ms} ms`)); } }, ms);
    });
  };
  const send = (f) => ws.send(JSON.stringify(f));
  const hello = (over = {}) => send({ type: 'hello', protocol: 2, host: { type: 'herdr', id: 'default', can: ['launch'], describes: 'rostr', durable: false, reads: ['usage', 'model', 'effort'] }, versions: { node: '0.2.0' }, channel_types: ['herdr-pane'], profiles: ['omp'], accepted_spaces: ['work'], ssh_target: null, last_revision: 0, ...over });
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  return { ws, frames, next, send, hello, opened, closed };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('condition not met'); await sleep(10); }
}
const agentBody = (node, o = {}) => ({ space: 'work', name: 'CIO', kind: 'omp', node, profile: 'omp', cwd: '/a/cio', ...o });

test('upgrade without a node token is refused with 401', async (t) => {
  const s = await start();
  t.after(s.stop);
  for (const token of ['rostr_nope', s.boot.token]) {
    const status = await new Promise((resolve) => {
      const ws = new WebSocket(s.url, { headers: { authorization: `Bearer ${token}` } });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => {});
    });
    assert.equal(status, 401);
  }
});

test('desired after hello: full set, revision, bindings; node marked connected', async (t) => {
  const s = await start();
  t.after(s.stop);
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const node = connect(s.url, s.office.token);
  await node.opened;
  node.hello();
  const d = await node.next('desired');
  assert.equal(d.revision, a.revision);
  assert.deepEqual(d.agents.map((x) => x.id), [a.id]);
  assert.deepEqual(d.bindings, {});
  assert.equal((await s.call('GET', `/v1/nodes/${s.office.id}`)).body.node.connected, true);
  node.ws.close();
});

test('POST /v1/agents pushes desired to that node only', async (t) => {
  const s = await start();
  t.after(s.stop);
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello(); laptop.hello();
  await office.next('desired'); await laptop.next('desired');
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const d = await office.next('desired');
  assert.deepEqual(d.agents.map((x) => x.id), [a.id]);
  await sleep(200);
  assert.deepEqual(laptop.frames, []);
  office.ws.close(); laptop.ws.close();
});

test('moving an agent pushes to the old and the new node', async (t) => {
  const s = await start();
  t.after(s.stop);
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello(); laptop.hello();
  await office.next('desired'); await laptop.next('desired');
  await s.call('PATCH', `/v1/agents/${a.id}`, { node: s.laptop.id });
  assert.deepEqual((await office.next('desired')).agents, []);
  assert.deepEqual((await laptop.next('desired')).agents.map((x) => x.id), [a.id]);
  await s.call('POST', `/v1/agents/${a.id}/retire`);
  assert.deepEqual((await laptop.next('desired')).agents, []);
  office.ws.close(); laptop.ws.close();
});

test('a second connection for the same node replaces the first', async (t) => {
  const s = await start();
  t.after(s.stop);
  const first = connect(s.url, s.office.token);
  await first.opened;
  first.hello();
  await first.next('desired');
  const second = connect(s.url, s.office.token);
  await second.opened;
  assert.equal(await first.closed, 4000);
  second.hello();
  await second.next('desired');
  await s.call('POST', '/v1/agents', agentBody(s.office.id));
  await second.next('desired');
  assert.equal(s.model.nodeRow(s.office.id).connected, 1);       // the replaced socket's close did not disconnect the node
  second.ws.close();
  await waitFor(() => s.model.nodeRow(s.office.id).connected === 0);
  const types = s.db.prepare('SELECT type FROM events WHERE node_id = ? ORDER BY seq').all(s.office.id).map((e) => e.type);
  assert.deepEqual(types.filter((x) => x.startsWith('node_')), ['node_enrolled', 'node_connected', 'node_connected', 'node_disconnected']);
});

test('report updates instances and observed channels; a recorded session is pushed back', async (t) => {
  const s = await start();
  t.after(s.stop);
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const node = connect(s.url, s.office.token);
  await node.opened;
  node.hello();
  await node.next('desired');
  node.send({
    type: 'report',
    instances: [{ id: 'w25:p4', uid: 't4',
      workspace_label: 'cio', cwd: '/a/cio', kind: 'omp', name: 'cio', status: 'working', session_id: 'S1', agent_id: a.id }],
    conflicts: [],
    channels: [{ agent_id: a.id, type: 'herdr-pane', source: 'observed', config: { herdr_session: 'default', socket_path: '/s', pane_id: 'w25:p4', herdr_name: 'cio' },
      display: { text: 'pane w25:p4 on workstation', commands: { prompt: ['herdr', 'agent', 'prompt', 'cio', '<text>'], remote_prefix: ['ssh', 'alice@workstation'] } } }],
    sessions: [{ agent_id: a.id, session_id: 'S1' }],
    results: [{ seq: 1, agent_id: a.id, type: 'launched', detail: { instance_id: 'w25:p4' } }],
  });
  const d = await node.next('desired');
  assert.equal(d.agents[0].session_id, 'S1');
  assert.deepEqual(d.bindings, { [a.id]: { instance_id: 'w25:p4', uid: 't4' } });
  const c = await s.call('GET', `/v1/agents/${a.id}/contact?type=herdr-pane`);
  assert.equal(c.status, 200);
  assert.equal(c.body.status, 'working');
  assert.equal(c.body.channels[0].config.pane_id, 'w25:p4');
  assert.deepEqual(c.body.channels[0].display.commands.remote_prefix, ['ssh', 'alice@workstation']);   // as the node described it
  node.send({ type: 'ack', revision: d.revision });
  node.ws.close();
});

test('policy and status changes push desired; journal activity affects sleep without pushing desired', async (t) => {
  let now = Date.now();
  const s = await start({ clock: () => now });
  t.after(s.stop);
  const settings = '/v1/settings/sleep-after';
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const ref = `/v1/agents/${a.id}`;
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello();
  laptop.hello();
  assert.equal((await office.next('desired')).sleep_after, null);
  assert.equal((await laptop.next('desired')).sleep_after, null);
  await s.call('PUT', settings, { sleep_after: '2s' });
  const policy = await office.next('desired');
  assert.equal(policy.sleep_after, '2s');
  assert.equal((await laptop.next('desired')).sleep_after, '2s');

  const pane = { agent_id: a.id, id: 'w1:p1', uid: 't1', kind: a.kind, cwd: a.cwd, focused: false, session_id: 'S1' };
  let revision = policy.revision;
  const report = async (report_id, status, extra = {}, observation = {}) => {
    office.send({ type: 'report', report_id, revision, instances: [{ ...pane, status, ...observation }], ...extra });
    assert.deepEqual(await office.next('report_ack'), { type: 'report_ack', report_id });
  };
  now += 3000;
  await report(1, 'working', { sessions: [{ agent_id: a.id, session_id: pane.session_id }] });
  const started = await office.next('desired');
  revision = started.revision;
  assert.equal(started.agents[0].last_active_at, new Date(now).toISOString());
  now += 500;
  await report(2, 'working', {}, { session_mtime: new Date(now).toISOString() });
  now += 500;
  await report(3, 'idle');
  const ended = await office.next('desired');
  assert.equal(ended.agents[0].last_active_at, new Date(now).toISOString());
  now += 1000;
  await report(4, 'done');
  const viewed = await office.next('desired');
  assert.equal(viewed.agents[0].last_active_at, new Date(now).toISOString());
  now += 1000;
  const session_mtime = new Date(now - 500).toISOString();
  await report(5, 'done', {}, { session_mtime });
  // A second acknowledged report is a barrier: any push from the preceding report would already be queued.
  await report(6, 'done', {}, { session_mtime });
  assert.deepEqual(office.frames, []);
  now += 2000;
  const sleep_request = { agent_id: a.id, instance_id: pane.id, uid: pane.uid, sleep_after: '2s', revision: started.agents[0].revision };
  await report(7, 'done', { sleep_requests: [sleep_request] }, { session_mtime });
  const asleep = (await office.next('desired')).agents[0];
  assert.equal(asleep.idle_since, session_mtime);
  assert.equal(asleep.sleep_uid, 't1');
  const pending = (await s.call('GET', ref)).body.agent;
  assert.equal(pending.asleep_at, asleep.asleep_at);
  assert.equal(pending.status, 'done');
  assert.ok(asleep.asleep_at);
  assert.ok(asleep.revision > a.revision);

  await s.call('PUT', settings, { sleep_after: null });
  assert.equal((await office.next('desired')).agents[0].asleep_at, asleep.asleep_at);
  assert.equal((await laptop.next('desired')).sleep_after, null);
  assert.equal((await s.call('PATCH', ref, { cwd: '/elsewhere' })).status, 409);
  now += 1000;
  const awake = (await s.call('POST', `${ref}/wake`)).body.agent;
  assert.equal(awake.asleep_at, null);
  assert.equal(awake.last_wake_at, new Date(now).toISOString());
  assert.equal((await office.next('desired')).agents[0].last_wake_at, awake.last_wake_at);
  now += 1000;
  assert.equal((await s.call('POST', `${ref}/wake`)).body.agent.last_wake_at, awake.last_wake_at);
  assert.deepEqual(laptop.frames, []);
  office.ws.close();
  laptop.ws.close();
});

test('configured channel changes push desired with channels to the agent node only; reported states show in contact', async (t) => {
  const s = await start();
  t.after(s.stop);
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello(); laptop.hello();
  assert.deepEqual((await office.next('desired')).agents[0].channels, []);
  await laptop.next('desired');
  const config = { identity: 'CIO', npub: 'npub1abc' };
  const { channel } = (await s.call('POST', `/v1/agents/${a.id}/channels`, { type: 'buzz', config })).body;
  assert.deepEqual((await office.next('desired')).agents[0].channels, [{ id: channel.id, type: 'buzz', config, ord: 0 }]);
  await s.call('PUT', `/v1/agents/${a.id}/channels/${channel.id}`, { config: { ...config, relay: 'wss://b' } });
  assert.equal((await office.next('desired')).agents[0].channels[0].config.relay, 'wss://b');
  const display = { text: 'Buzz #CIO (npub1abc) on wss://b' };
  office.send({ type: 'report', instances: [], conflicts: [], sessions: [], results: [],
    channels: [{ channel_id: channel.id, source: 'configured', state: 'attached', detail: { display } }] });
  await waitFor(() => s.db.prepare('SELECT state FROM channels WHERE id = ?').get(channel.id).state === 'attached');
  const c = (await s.call('GET', `/v1/agents/${a.id}/contact?type=buzz`)).body.channels[0];
  assert.equal(c.state, 'attached');
  assert.deepEqual(c.display, display);
  await sleep(100);
  assert.deepEqual(office.frames, []);                                    // a state report is not a desired change: no push
  assert.equal((await s.call('DELETE', `/v1/agents/${a.id}/channels/${channel.id}`)).status, 204);
  assert.deepEqual((await office.next('desired')).agents[0].channels, []);
  await sleep(200);
  assert.deepEqual(laptop.frames, []);
  assert.deepEqual(s.db.prepare("SELECT type FROM events WHERE type LIKE 'channel_%' ORDER BY seq").all().map((e) => e.type),
    ['channel_added', 'channel_changed', 'channel_attached', 'channel_removed']);
  office.ws.close(); laptop.ws.close();
});

test('agent_changes push the node its new desired state: register (with its reports_to and binding), link, retire', async (t) => {
  const s = await start();
  t.after(s.stop);
  const lead = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const dev = (await s.call('POST', '/v1/agents', agentBody(s.office.id, { name: 'dev', cwd: '/w/dev' }))).body.agent;
  const node = connect(s.url, s.office.token);
  await node.opened;
  node.hello();
  let d = await node.next('desired');
  assert.deepEqual(d.agents.map((a) => a.reports_to), [null, null]);
  const pane = { id: 'w8:p1', workspace_label: 'CIO-68', cwd: '/w/a', kind: 'omp', name: 'cio-68', status: 'working', session_id: null, agent_id: null };
  const report = (agentChanges) => node.send({ type: 'report', revision: d.revision, instances: [pane], conflicts: [], sessions: [], results: [], channels: [], agent_changes: agentChanges });
  report([{ op: 'register', instance_id: 'w8:p1', name: 'CIO-68', space: 'work', kind: 'omp', cwd: '/w/a', profile: 'omp', reports_to: lead.id }]);
  d = await node.next('desired');
  const worker = d.agents.find((a) => a.name === 'CIO-68');
  assert.equal(worker.reports_to, lead.principal_id);
  assert.deepEqual(d.bindings[worker.id], { instance_id: 'w8:p1' });
  report([{ op: 'link', agent_id: dev.id, reports_to: lead.id }]);
  d = await node.next('desired');
  assert.equal(d.agents.find((a) => a.id === dev.id).reports_to, lead.principal_id);
  report([{ op: 'retire', agent_id: worker.id, cause: 'owner', reason: 'worktree_removed', path: '/w/a' }]);
  d = await node.next('desired');
  assert.deepEqual(d.agents.map((a) => a.name).sort(), ['CIO', 'dev']);
  report([{ op: 'retire', agent_id: worker.id, cause: 'owner', reason: 'worktree_removed', path: '/w/a' }]);   // resent, nothing changes: no push
  await sleep(150);
  assert.deepEqual(node.frames, []);
  node.ws.close();
});

test('expiration results retire through the normal desired push and durable report acknowledgement', async (t) => {
  const s = await start();
  t.after(s.stop);
  const expires_at = '2020-01-01T00:00:00.000Z';
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id, { expires_at }))).body.agent;
  const node = connect(s.url, s.office.token);
  await node.opened;
  node.hello();
  const before = await node.next('desired');
  assert.equal(before.agents[0].expires_at, expires_at);
  const result = { seq: 1, agent_id: a.id, type: 'expired', detail: { expires_at, instance_id: null } };
  const report = (report_id) => ({ type: 'report', report_id, revision: before.revision, instances: [], conflicts: [],
    channels: [], sessions: [], results: [result] });
  node.send(report(1));
  assert.equal((await node.next('report_ack')).report_id, 1);
  const after = await node.next('desired');
  assert.deepEqual(after.agents, []);
  assert.ok(after.revision > before.revision);
  node.send(report(2));
  assert.equal((await node.next('report_ack')).report_id, 2);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'agent_retired' AND agent_id = ?").get(a.id).n, 1);
  assert.equal((await s.call('GET', `/v1/agents/${a.id}`)).body.agent.status, 'retired');
  node.ws.close();
});

test('frames before hello, unparseable frames and revoked tokens get an error frame and a close', async (t) => {
  const s = await start();
  t.after(s.stop);
  const early = connect(s.url, s.office.token);
  await early.opened;
  early.send({ type: 'report', instances: [] });
  assert.equal((await early.next('error')).error, 'hello_required');
  assert.equal(await early.closed, 1008);

  const { body } = await s.call('POST', '/v1/tokens', { principal: s.laptop.id });
  const node = connect(s.url, body.token);
  await node.opened;
  node.hello();
  await node.next('desired');
  node.ws.send('{oops');
  assert.equal((await node.next('error')).error, 'bad_frame');

  const again = connect(s.url, body.token);
  await again.opened;
  again.hello();
  await again.next('desired');
  s.model.tx(() => s.db.prepare('UPDATE credentials SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), body.id));
  again.send({ type: 'ack', revision: 0 });
  assert.equal((await again.next('error')).error, 'revoked');
  assert.equal(await again.closed, 1008);
});

test('ping: a client that never pongs is dropped after two intervals; one that pongs stays', async (t) => {
  const s = await start({ pingMs: 50 });
  t.after(s.stop);
  const silent = connect(s.url, s.office.token, { autoPong: false });
  const live = connect(s.url, s.laptop.token);
  await Promise.all([silent.opened, live.opened]);
  silent.hello(); live.hello();
  await silent.closed;
  await sleep(150);
  assert.equal(live.ws.readyState, WebSocket.OPEN);
  live.ws.close();
});

test('a malformed upgrade URL, a protocol-violating frame and an oversized frame end that connection, never the server', async (t) => {
  const s = await start();
  t.after(s.stop);
  const status = await new Promise((resolve) => {
    const sock = require('node:net').connect(new URL(s.base).port, '127.0.0.1', () => sock.write(
      'GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    let out = '';
    sock.on('data', (d) => { out += d; });
    sock.on('close', () => resolve(out.split('\r\n')[0]));
  });
  assert.equal(status, 'HTTP/1.1 400 Bad Request');

  const other = connect(s.url, s.laptop.token);
  await other.opened;
  other.hello();
  await other.next('desired');

  const bad = connect(s.url, s.office.token);
  await bad.opened;
  bad.hello();
  await bad.next('desired');
  bad.ws.on('error', () => {});
  bad.ws._socket.write(Buffer.from([0x81, 0x02, 0xff, 0xfe])); // an unmasked client frame
  await bad.closed;

  const big = connect(s.url, s.office.token);
  await big.opened;
  big.hello();
  await big.next('desired');
  big.ws.on('error', () => {});
  big.send({ type: 'report', padding: 'x'.repeat(9 << 20) });
  assert.equal(await big.closed, 1009);

  other.send({ type: 'ack', revision: 0 });
  await sleep(50);
  assert.equal(other.ws.readyState, WebSocket.OPEN);
  assert.equal((await s.call('GET', '/v1/nodes')).status, 200);
  other.ws.close();
});

test('revoking a node token through the API closes its connection at once', async (t) => {
  const s = await start();
  t.after(s.stop);
  const { body } = await s.call('POST', '/v1/tokens', { principal: s.laptop.id });
  const node = connect(s.url, body.token);
  await node.opened;
  node.hello();
  await node.next('desired');
  assert.equal((await s.call('DELETE', `/v1/tokens/${body.id}`)).status, 204);
  assert.equal((await node.next('error')).error, 'revoked');
  assert.equal(await node.closed, 1008);
});

test('a viewer-scoped node token cannot open the managing socket', async (t) => {
  const s = await start();
  t.after(s.stop);
  const { body } = await s.call('POST', '/v1/tokens', { principal: s.office.id, scope: 'viewer' });
  const status = await new Promise((resolve) => {
    const ws = new WebSocket(s.url, { headers: { authorization: `Bearer ${body.token}` } });
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); res.resume(); });
    ws.on('error', () => {});
  });
  assert.equal(status, 403);
});

test('report acknowledgement follows committed usage; resending the absolute bucket counts it once', async (t) => {
  const s = await start();
  t.after(s.stop);
  const { body: { agent } } = await s.call('POST', '/v1/agents', agentBody(s.office.id));
  const node = connect(s.url, s.office.token);
  await node.opened;
  node.hello();
  await node.next('desired');
  const report = { type: 'report', report_id: 1, usage: [{ agent_id: agent.id, session: 'S1', role: 'main', name: null,
    model: 'example-model', hour: new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString(),
    input: 42, output: 3, cache_read: 0, cache_write: 0, reasoning: 0, cost: null }] };
  for (const report_id of [1, 2]) {
    node.send({ ...report, report_id });
    assert.deepEqual(await node.next('report_ack'), { type: 'report_ack', report_id });
    const { body } = await s.call('GET', `/v1/usage?agent=${agent.id}`);
    assert.equal(body.rows[0].input, 42);
    assert.equal(body.rows[0].output, 3);
  }
  node.ws.close();
});

test('a hello in another protocol gets an error telling to update rostr and a close; the node is not connected', async (t) => {
  const s = await start();
  t.after(s.stop);
  for (const protocol of [1, 3, '2', undefined]) {
    const old = connect(s.url, s.office.token);
    await old.opened;
    old.hello({ protocol, channel_types: ['old'] });
    const error = await old.next('error');
    assert.equal(error.error, 'protocol');
    assert.match(error.detail, /protocol 2.*update rostr on this computer/);
    assert.equal(await old.closed, 1008);
    assert.equal(old.frames.some((f) => f.type === 'desired'), false);
  }
  const { node } = (await s.call('GET', `/v1/nodes/${s.office.id}`)).body;
  assert.deepEqual([node.connected, node.last_seen_at, node.host, node.channel_types], [false, null, null, []]);
  // a client refused every second until someone updates it leaves nothing in the log: it was never connected
  const updated = connect(s.url, s.office.token);
  await updated.opened;
  updated.hello();
  await updated.next('desired');
  const log = () => s.db.prepare("SELECT type FROM events WHERE type IN ('node_connected', 'node_disconnected') ORDER BY seq").all().map((e) => e.type);
  assert.deepEqual(log(), ['node_connected']);
  // one that replaces a connected node and is refused did end that connection
  const old = connect(s.url, s.office.token);
  await old.opened;
  old.hello({ protocol: 1 });
  await old.closed;
  await waitFor(() => log().length === 2);
  assert.deepEqual(log(), ['node_connected', 'node_disconnected']);
});

test('GET /v1/nodes shows the host and channel types of the last hello; no host until one is said', async (t) => {
  const s = await start();
  t.after(s.stop);
  const shown = async () => Object.fromEntries((await s.call('GET', '/v1/nodes')).body.nodes.map((n) => [n.id, [n.host, n.channel_types]]));
  assert.deepEqual(await shown(), { [s.office.id]: [null, []], [s.laptop.id]: [null, []] });
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello({ channel_types: ['herdr-pane', 'buzz'] });
  laptop.hello({ host: { type: 't3code', id: 'x'.repeat(129), can: ['describe', 7, 'y'.repeat(33), ...Array(20).fill('more')], describes: 'host', durable: true, extra: 1 } });
  await Promise.all([office.next('desired'), laptop.next('desired')]);
  assert.deepEqual(await shown(), {
    [s.office.id]: [{ type: 'herdr', id: 'default', can: ['launch'], describes: 'rostr', durable: false, reads: ['usage', 'model', 'effort'] }, ['herdr-pane', 'buzz']],
    [s.laptop.id]: [{ type: 't3code', id: null, can: ['describe', ...Array(15).fill('more')], describes: 'host', durable: true, reads: [] }, ['herdr-pane']],
  });
  for (const host of [undefined, 'herdr', { type: 'Herdr' }, { id: 'default' }]) {
    const again = connect(s.url, s.office.token);
    await again.opened;
    again.hello({ host });
    await again.next('desired');
    assert.equal((await shown())[s.office.id][0], null, JSON.stringify(host));
  }
});

test('rebinding an agent pushes updated desired frames to both old and new nodes (including takeover)', async (t) => {
  const s = await start();
  t.after(s.stop);
  const a = (await s.call('POST', '/v1/agents', agentBody(s.office.id))).body.agent;
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello();
  laptop.hello({
    host: { type: 't3code', id: 'env-1', can: [], describes: 'host', durable: true, reads: ['model'] },
    channel_types: ['t3-thread'], profiles: [],
  });
  await Promise.all([office.next('desired'), laptop.next('desired')]);

  // Report an observed thread on laptop, then adopt it as a duplicate agent with a live channel
  laptop.send({
    type: 'report', report_id: 1, revision: s.model.desiredFor(s.laptop.id).revision,
    instances: [{ id: 'thread-1', workspace_label: 'app', cwd: '/a/app', kind: 'gemini', name: 'Thread One', profile: 'gemini-work', status: 'idle', session_id: 'thread-1', agent_id: null }],
  });
  await laptop.next('report_ack');
  const dup = (await s.call('POST', '/v1/agents/adopt', { node: s.laptop.id, instance_id: 'thread-1', space: 'work' })).body.agent;
  await laptop.next('desired');
  laptop.send({
    type: 'report', report_id: 2, revision: s.model.desiredFor(s.laptop.id).revision,
    instances: [{ id: 'thread-1', workspace_label: 'app', cwd: '/a/app', kind: 'gemini', name: 'Thread One', profile: 'gemini-work', status: 'working', session_id: 'thread-1', agent_id: dup.id }],
    channels: [{ agent_id: dup.id, type: 't3-thread', source: 'observed', config: { thread_id: 'thread-1' }, display: { text: 'thread-1' }, label: 'Thread One' }],
  });
  await Promise.all([laptop.next('report_ack'), laptop.next('desired')]);

  // Rebind `a` from office (herdr) onto laptop (t3code) taking over `dup`
  const res = await s.call('POST', `/v1/agents/${a.id}/rebind`, { node: s.laptop.id, instance_id: 'thread-1', takeover: true });
  assert.equal(res.status, 200);
  const [oldDesired, newDesired] = await Promise.all([office.next('desired'), laptop.next('desired')]);
  assert.deepEqual(oldDesired.agents, []);
  assert.deepEqual(newDesired.agents.map((x) => x.id), [a.id]);
  assert.deepEqual(newDesired.bindings, { [a.id]: { instance_id: 'thread-1' } });
  // A cached report on reconnect sees the previous owner. It needs a fresh pass, not an ack that
  // would discard the node's buffered results before a report commits.
  laptop.send({ type: 'report', report_id: 3, revision: dup.revision, instances: [], channels: [] });
  const refreshed = await laptop.next('desired');
  assert.deepEqual(refreshed.bindings, newDesired.bindings);
  assert.equal(laptop.frames.some((f) => f.type === 'report_ack' && f.report_id === 3), false);
  const contact = await s.call('GET', `/v1/agents/${a.id}/contact`);
  assert.equal(contact.status, 200);
  assert.equal(contact.body.channels[0].type, 't3-thread');
  office.ws.close(); laptop.ws.close();
});

test('per-space sleep_after pushes only to nodes in that space and validates sleep requests at the space delay', async (t) => {
  let now = Date.parse('2026-12-15T12:00:00.000Z');
  const s = await start({ clock: () => now });
  t.after(s.stop);
  await s.call('POST', '/v1/spaces', { slug: 'personal', name: 'Personal' });
  const workAgent = (await s.call('POST', '/v1/agents', agentBody(s.office.id, { name: 'work-a', space: 'work' }))).body.agent;
  const keepAgent = (await s.call('POST', '/v1/agents', agentBody(s.office.id, { name: 'work-keep', space: 'work', sleep_after: 'never' }))).body.agent;
  const personalAgent = (await s.call('POST', '/v1/agents', agentBody(s.laptop.id, { name: 'pers-a', space: 'personal' }))).body.agent;
  const office = connect(s.url, s.office.token);
  const laptop = connect(s.url, s.laptop.token);
  await Promise.all([office.opened, laptop.opened]);
  office.hello({ accepted_spaces: ['work'] });
  laptop.hello({ accepted_spaces: ['personal'] });
  await Promise.all([office.next('desired'), laptop.next('desired')]);

  await s.call('PUT', '/v1/settings/sleep-after', { sleep_after: '24h' });
  await Promise.all([office.next('desired'), laptop.next('desired')]);

  // Changing work space pushes only to office (not laptop) and sets effective sleep_after on work-a only.
  await s.call('PUT', '/v1/spaces/work/sleep-after', { sleep_after: '2s' });
  const pushed = await office.next('desired');
  assert.equal(pushed.sleep_after, '24h');
  assert.equal(pushed.agents.find((a) => a.id === workAgent.id).sleep_after, '2s');
  assert.equal(pushed.agents.find((a) => a.id === keepAgent.id).sleep_after, 'never');
  // Agent GET still shows its own sleep_after (null = default), not the space override.
  assert.equal((await s.call('GET', `/v1/agents/${workAgent.id}`)).body.agent.sleep_after, null);
  // Barrier on laptop: no desired frame was queued for the personal-only node.
  laptop.send({ type: 'report', report_id: 1, revision: s.model.desiredFor(s.laptop.id).revision, instances: [] });
  assert.deepEqual(await laptop.next('report_ack'), { type: 'report_ack', report_id: 1 });
  assert.deepEqual(laptop.frames, []);
  assert.equal(s.model.desiredFor(s.laptop.id).agents.find((a) => a.id === personalAgent.id).sleep_after, null);

  // Server accepts sleep_request at the space's 2s delay (well under global 24h).
  const pane = { agent_id: workAgent.id, id: 'w1:p1', uid: 't1', kind: 'omp', cwd: workAgent.cwd, focused: false, session_id: 'S1', status: 'idle' };
  office.send({ type: 'report', report_id: 1, revision: pushed.revision, instances: [pane], sessions: [{ agent_id: workAgent.id, session_id: 'S1' }] });
  assert.deepEqual(await office.next('report_ack'), { type: 'report_ack', report_id: 1 });
  const withSession = await office.next('desired');
  now += 3000;
  const req = { agent_id: workAgent.id, instance_id: pane.id, uid: pane.uid, sleep_after: '2s', revision: withSession.agents.find((a) => a.id === workAgent.id).revision };
  office.send({ type: 'report', report_id: 2, revision: withSession.revision, instances: [pane], sleep_requests: [req] });
  assert.deepEqual(await office.next('report_ack'), { type: 'report_ack', report_id: 2 });
  const asleep = (await office.next('desired')).agents.find((a) => a.id === workAgent.id);
  assert.ok(asleep.asleep_at);
  assert.equal(asleep.sleep_reason, 'idle 2s');

  // Space set to `never` blocks sleep for agents without an explicit duration, while an agent override wins over space `never`.
  await s.call('POST', `/v1/agents/${workAgent.id}/wake`);
  await office.next('desired');
  await s.call('PUT', '/v1/spaces/work/sleep-after', { sleep_after: 'never' });
  const optedOut = await office.next('desired');
  assert.equal(optedOut.agents.find((a) => a.id === workAgent.id).sleep_after, 'never');
  now += 10_000;
  const blockedReq = { agent_id: workAgent.id, instance_id: pane.id, uid: pane.uid, sleep_after: '24h', revision: optedOut.agents.find((a) => a.id === workAgent.id).revision };
  office.send({ type: 'report', report_id: 3, revision: optedOut.revision, instances: [pane], sleep_requests: [blockedReq] });
  assert.deepEqual(await office.next('report_ack'), { type: 'report_ack', report_id: 3 });
  assert.equal((await s.call('GET', `/v1/agents/${workAgent.id}`)).body.agent.asleep_at, null);

  await s.call('PATCH', `/v1/agents/${workAgent.id}`, { sleep_after: '2s' });
  const agentOverride = await office.next('desired');
  assert.equal(agentOverride.agents.find((a) => a.id === workAgent.id).sleep_after, '2s');
  const overrideReq = { agent_id: workAgent.id, instance_id: pane.id, uid: pane.uid, sleep_after: '2s', revision: agentOverride.agents.find((a) => a.id === workAgent.id).revision };
  office.send({ type: 'report', report_id: 4, revision: agentOverride.revision, instances: [pane], sleep_requests: [overrideReq] });
  assert.deepEqual(await office.next('report_ack'), { type: 'report_ack', report_id: 4 });
  const sleptOverride = (await office.next('desired')).agents.find((a) => a.id === workAgent.id);
  assert.equal(sleptOverride.sleep_reason, 'idle 2s');
  office.ws.close(); laptop.ws.close();
});
