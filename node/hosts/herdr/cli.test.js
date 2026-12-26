const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { makeHerdr, socketPathFor, sessionOfSocket, nodeSession } = require('./cli');

function fakeSpawn(reply) {
  const calls = [];
  const spawn = (bin, args, opts) => { calls.push({ bin, args, socket: opts.env.HERDR_SOCKET_PATH }); return reply(args); };
  return { spawn, calls };
}

test('socketPathFor follows herdr: default vs named session, XDG_CONFIG_HOME', () => {
  delete process.env.XDG_CONFIG_HOME;
  assert.equal(socketPathFor('default'), path.join(os.homedir(), '.config/herdr/herdr.sock'));
  assert.equal(socketPathFor('rostr-test'), path.join(os.homedir(), '.config/herdr/sessions/rostr-test/herdr.sock'));
  process.env.XDG_CONFIG_HOME = '/x';
  assert.equal(socketPathFor('rostr-test'), '/x/herdr/sessions/rostr-test/herdr.sock');
  delete process.env.XDG_CONFIG_HOME;
});

test("nodeSession: ROSTR_NODE_SESSION, else HERDR_SOCKET_PATH's session (socketPathFor inverted), else default", () => {
  process.env.XDG_CONFIG_HOME = '/x';
  assert.equal(nodeSession({}), 'default');
  assert.equal(nodeSession({ HERDR_SOCKET_PATH: '/x/herdr/herdr.sock' }), 'default');
  assert.equal(nodeSession({ HERDR_SOCKET_PATH: '/x/herdr/sessions/work2/herdr.sock' }), 'work2');
  assert.equal(nodeSession({ HERDR_SOCKET_PATH: '/x/herdr/./sessions/work2//herdr.sock' }), 'work2');
  assert.equal(nodeSession({ ROSTR_NODE_SESSION: 'other', HERDR_SOCKET_PATH: '/x/herdr/herdr.sock' }), 'other');
  for (const s of ['default', 'work2', 'a.b_c-1']) assert.equal(sessionOfSocket(socketPathFor(s)), s);
  // a socket herdr would not use for a session (HERDR_SOCKET_PATH override, another XDG_CONFIG_HOME) is an error
  for (const p of ['/tmp/custom.sock', '/y/herdr/herdr.sock', '/x/herdr/sessions/herdr.sock', '/x/herdr/sessions/a/b/herdr.sock', '/x/herdr/sessions/../herdr.sock2']) {
    assert.throws(() => nodeSession({ HERDR_SOCKET_PATH: p }), (e) => e.message.includes(p) && /ROSTR_NODE_SESSION/.test(e.message), p);
  }
  for (const s of ['a/b', '..', 'x y']) assert.throws(() => nodeSession({ ROSTR_NODE_SESSION: s }), /not a herdr session name/);
  delete process.env.XDG_CONFIG_HOME;
});

test('cli returns result, {} for empty stdout, text for --version; always targets the socket', () => {
  const { spawn, calls } = fakeSpawn((args) => {
    if (args[0] === 'agent') return { status: 0, stdout: '{"id":"cli:agent:list","result":{"type":"agent_list","agents":[]}}\n', stderr: '' };
    if (args[0] === 'pane') return { status: 0, stdout: '', stderr: '' };
    return { status: 0, stdout: 'herdr 0.8.2\n', stderr: '' };
  });
  const h = makeHerdr({ socketPath: '/s.sock', bin: 'herdr', spawn });
  assert.deepEqual(h.cli(['agent', 'list']), { type: 'agent_list', agents: [] });
  assert.deepEqual(h.cli(['pane', 'run', 'w1:p1', "'cl'"]), {});
  assert.equal(h.version(), '0.8.2');
  assert.ok(calls.every((c) => c.socket === '/s.sock'));
});

test('cli error: herdr JSON on stderr → HerdrError with the herdr code; message omits arguments', () => {
  const { spawn } = fakeSpawn(() => ({
    status: 1, stdout: '',
    stderr: '{"id":"cli:agent:rename","error":{"code":"agent_name_taken","message":"agent name cio is already used; candidates: pane_id=w2:p1"}}\n',
  }));
  const h = makeHerdr({ socketPath: '/s.sock', spawn });
  assert.throws(() => h.cli(['agent', 'rename', 'w1:p1', 'cio']), (e) => {
    assert.equal(e.code, 'agent_name_taken');
    assert.match(e.message, /^herdr agent rename: agent_name_taken agent name cio is already used/);
    return true;
  });
});

test('cli error: plain stderr (usage) → exit_<n> code', () => {
  const { spawn } = fakeSpawn(() => ({ status: 2, stdout: '', stderr: 'usage: herdr pane run <pane> <command>\n' }));
  const h = makeHerdr({ socketPath: '/s.sock', spawn });
  assert.throws(() => h.cli(['pane', 'run', 'secret-env-here']), (e) => e.code === 'exit_2' && !e.message.includes('secret-env-here'));
});

test('read answers as cli does, and the node keeps running while herdr is slow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-herdr-'));
  const bin = path.join(dir, 'herdr');
  fs.writeFileSync(bin, `#!/bin/sh
case "$1" in
  agent) sleep 0.3; echo '{"id":"x","result":{"agents":[]}}' ;;
  pane) echo '{"id":"x","error":{"code":"pane_not_found","message":"gone"}}' >&2; exit 1 ;;
  hang) exec sleep 5 ;;
esac
`, { mode: 0o755 });
  const h = makeHerdr({ socketPath: '/s.sock', bin });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  try {
    assert.deepEqual(await h.read(['agent', 'list']), { agents: [] });
    assert.ok(ticks > 3, `${ticks} ticks`);
    await assert.rejects(h.read(['pane', 'list']), { code: 'pane_not_found', message: 'herdr pane list: pane_not_found gone' });
    await assert.rejects(h.read(['hang', 'now'], { timeout: 50 }), { code: 'ETIMEDOUT' });
    await assert.rejects(makeHerdr({ socketPath: '/s.sock', bin: path.join(dir, 'none') }).read(['pane', 'list']), { code: 'ENOENT' });
  } finally {
    clearInterval(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeSocketServer(onLine) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-sock-'));
  const socketPath = path.join(dir, 'herdr.sock');
  const server = net.createServer((conn) => {
    conn.setEncoding('utf8');
    conn.once('data', (line) => onLine(JSON.parse(line), conn));
  });
  return new Promise((resolve) => server.listen(socketPath, () => resolve({ server, socketPath })));
}

test('subscribe: sends events.subscribe, skips the ack, delivers events, onClose(null) on EOF', async () => {
  let request;
  const { server, socketPath } = await fakeSocketServer((req, conn) => {
    request = req;
    conn.write('{"id":"rostr-sub","result":{"type":"subscription_started"}}\n');
    conn.write('{"event":"pane_exited","data":{"pane_id":"w1:p1","workspace_id":"w1"}}\n{"event":"pane_cl');
    conn.end('osed","data":{"pane_id":"w1:p2","workspace_id":"w1"}}\n');
  });
  const events = [];
  const closed = await new Promise((resolve) => makeHerdr({ socketPath }).subscribe(['pane.exited', 'pane.closed'], (e) => events.push(e), resolve));
  server.close();
  assert.deepEqual(request, { id: 'rostr-sub', method: 'events.subscribe', params: { subscriptions: [{ type: 'pane.exited' }, { type: 'pane.closed' }] } });
  assert.deepEqual(events.map((e) => e.event), ['pane_exited', 'pane_closed']);
  assert.equal(closed, null);
});

test('subscribe: a rejected subscribe closes with the error', async () => {
  const { server, socketPath } = await fakeSocketServer((req, conn) => {
    conn.write('{"id":"rostr-sub","error":{"code":"invalid_params","message":"unknown event"}}\n');
  });
  const err = await new Promise((resolve) => makeHerdr({ socketPath }).subscribe(['pane.nope'], () => {}, resolve));
  server.close();
  assert.equal(err.code, 'invalid_params');
});
