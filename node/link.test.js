const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { connect, retryDelay } = require('./link');

const FAST = { minMs: 10, maxMs: 40 };
const hello = () => ({ type: 'hello', versions: { node: '0.2.0' }, plugins: ['herdr', 'herdr-pane'], profiles: ['cl'], accepted_spaces: ['personal'], ssh_target: null, last_revision: 0 });

// A /v1/node stand-in. accept(req, n) → true to upgrade attempt n (1-based), or an HTTP status to refuse it.
function server(accept = () => true) {
  const http_ = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const s = { attempts: 0, sockets: [], frames: [], auth: [], url: null };
  http_.on('upgrade', (req, socket, head) => {
    s.attempts++;
    s.auth.push(req.headers.authorization);
    const verdict = accept(req, s.attempts);
    if (verdict !== true) { socket.end(`HTTP/1.1 ${verdict} No\r\n\r\n`); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      s.sockets.push(ws);
      ws.on('message', (d) => { s.frames.push(JSON.parse(d)); s.onFrame?.(JSON.parse(d), ws); });
    });
  });
  s.close = () => new Promise((r) => { for (const ws of wss.clients) ws.terminate(); http_.close(r); });
  return new Promise((r) => http_.listen(0, '127.0.0.1', () => { s.url = `ws://127.0.0.1:${http_.address().port}/v1/node`; r(s); }));
}
const until = async (pred, ms = 2000) => {
  for (const t0 = Date.now(); !pred(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() - t0 > ms) throw new Error('timed out');
};

test('retryDelay: jittered exponential from 1 s, capped at 60 s', () => {
  assert.equal(retryDelay(0, undefined, () => 0), 500);
  assert.equal(retryDelay(0, undefined, () => 1), 1000);
  assert.equal(retryDelay(3, undefined, () => 1), 8000);
  assert.equal(retryDelay(20, undefined, () => 0), 30_000);
  assert.equal(retryDelay(20, undefined, () => 1), 60_000);
});

test('bearer token, hello first, desired delivered to onDesired', async () => {
  const s = await server();
  s.onFrame = (f, ws) => { if (f.type === 'hello') ws.send(JSON.stringify({ type: 'desired', revision: 3, agents: [], bindings: {} })); };
  const got = [];
  const link = connect({ url: s.url, token: 'rostr_t', hello, onDesired: (d) => got.push(d), retry: FAST });
  await until(() => got.length === 1);
  assert.deepEqual(s.auth, ['Bearer rostr_t']);
  assert.equal(s.frames[0].type, 'hello');
  assert.deepEqual(got[0], { type: 'desired', revision: 3, agents: [], bindings: {} });
  assert.equal(link.connected, true);
  link.close(); await s.close();
});

test('frames sent while disconnected are queued (latest per type) and flushed after hello', async () => {
  const s = await server((req, n) => (n === 1 ? 503 : true)); // first attempt refused, second accepted
  const sent = [];
  s.onFrame = (f, ws) => { if (f.type === 'report') ws.send(JSON.stringify({ type: 'report_ack', report_id: f.report_id })); };
  const link = connect({ url: s.url, token: 't', hello, onDesired: () => {}, retry: FAST });
  link.send({ type: 'report', n: 1 }, () => sent.push(1));
  link.send({ type: 'report', n: 2 }, () => sent.push(2));
  link.send({ type: 'ack', revision: 7 });
  await until(() => s.frames.length === 3);
  assert.equal(s.attempts, 2);
  assert.deepEqual(s.frames.map((f) => f.type), ['hello', 'report', 'ack']);
  assert.equal(s.frames[1].n, 2);
  await until(() => sent.length === 1);
  assert.deepEqual(sent, [2]); // the superseded frame never reports sent
  link.close(); await s.close();
});

test('reconnects after the server drops the connection and says hello again', async () => {
  const s = await server();
  s.onFrame = (f, ws) => { if (f.type === 'hello' && s.attempts === 1) ws.close(1001, 'restart'); };
  const link = connect({ url: s.url, token: 't', hello, onDesired: () => {}, retry: FAST });
  await until(() => s.frames.filter((f) => f.type === 'hello').length === 2);
  link.close(); await s.close();
});

test('a server that takes the connection and refuses the hello is redialled ever more slowly; the delay starts over once one answers with desired', async () => {
  const s = await server();
  let accept = false;
  const dials = [];
  s.onFrame = (f, ws) => {
    if (f.type !== 'hello') return;
    dials.push(Date.now());
    if (accept) return ws.send(JSON.stringify({ type: 'desired', revision: 1, agents: [] }));
    ws.send(JSON.stringify({ type: 'error', error: 'protocol', detail: 'this server speaks node protocol 3' }));
    ws.close(1008, 'protocol');
  };
  const logs = [];
  let desired = 0;
  const link = connect({ url: s.url, token: 't', hello, onDesired: () => { desired++; }, log: (m) => logs.push(m), retry: { minMs: 20, maxMs: 160 } });
  await until(() => dials.length === 5);
  // delays in the upper half of 20, 40, 80, 160: the fourth wait alone is longer than the first two together
  const delays = logs.filter((m) => m.startsWith('disconnected')).map((m) => Number(/retry in (\d+) ms/.exec(m)[1]));
  assert.ok(delays[0] <= 20 && delays[1] > 20 - 1 && delays[2] >= 40 && delays[3] >= 80, `delays ${delays}`);
  assert.match(logs.find((m) => m.startsWith('server error')), /server error: protocol \("this server speaks node protocol 3"\)/);
  accept = true;
  await until(() => desired === 1);
  s.sockets.at(-1).close(1001, 'restart');
  await until(() => desired === 2);
  assert.ok(Number(/retry in (\d+) ms/.exec(logs.filter((m) => m.startsWith('disconnected')).at(-1))[1]) <= 20, 'the delay started over');
  link.close(); await s.close();
});

test('HTTP 401 at upgrade is fatal: onFatal, no retry', async () => {
  const s = await server(() => 401);
  const fatal = await new Promise((resolve) => connect({ url: s.url, token: 'bad', hello, onDesired: () => {}, onFatal: resolve, retry: FAST }));
  assert.match(fatal.message, /HTTP 401/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.attempts, 1);
  await s.close();
});

test('error frame "revoked" is fatal; close 4000 (replaced) is fatal', async () => {
  for (const [kill, expect] of [
    [(ws) => { ws.send(JSON.stringify({ type: 'error', error: 'revoked', detail: null })); ws.close(1008); }, /revoked/],
    [(ws) => ws.close(4000, 'replaced'), /replaced/],
  ]) {
    const s = await server();
    s.onFrame = (f, ws) => { if (f.type === 'hello') kill(ws); };
    const fatal = await new Promise((resolve) => connect({ url: s.url, token: 't', hello, onDesired: () => {}, onFatal: resolve, retry: FAST }));
    assert.match(fatal.message, expect);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.attempts, 1);
    await s.close();
  }
});

test('a silent server (no frames, no pings) is dropped and redialled', async () => {
  const s = await server();
  const link = connect({ url: s.url, token: 't', hello, onDesired: () => {}, retry: FAST, silenceMs: 50 });
  await until(() => s.attempts >= 2);
  link.close(); await s.close();
});

test('a report lost before the server commits is resent after reconnect, and cleared only by its matching acknowledgement', async (t) => {
  const s = await server();
  t.after(() => s.close());
  const delivered = [];
  let desired = 0;
  const link = connect({ url: s.url, token: 't', hello, onDesired: () => desired++, retry: FAST });
  t.after(() => link.close());
  s.onFrame = (f, ws) => {
    if (f.type === 'report' && s.attempts === 1) ws.terminate(); // bytes reached the socket, but no commit
  };
  link.send({ type: 'report', usage: [{ input: 42 }] }, () => delivered.push(42));
  await until(() => s.frames.filter((f) => f.type === 'report').length === 2);
  assert.deepEqual(delivered, []);
  const last = s.frames.filter((f) => f.type === 'report').at(-1);
  assert.deepEqual(last.usage, [{ input: 42 }]);
  const ws = s.sockets.at(-1);
  ws.send(JSON.stringify({ type: 'report_ack', report_id: last.report_id - 1 }));
  ws.send(JSON.stringify({ type: 'desired', revision: 2, agents: [], bindings: {} }));
  await until(() => desired === 1);
  assert.deepEqual(delivered, []);
  ws.send(JSON.stringify({ type: 'report_ack', report_id: last.report_id }));
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered, [42]);
});
