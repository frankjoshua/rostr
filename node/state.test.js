const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { stateDir, readJson, writeJson, liveLoop, lockLoop } = require('./state');

for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'ROSTR_NODE_STATE', 'HERDR_PLUGIN_STATE_DIR', 'XDG_CONFIG_HOME']) delete process.env[v];

test("state dir: ROSTR_NODE_STATE, else herdr's state dir for the rostr plugin; a named session's node in sessions/<session> below it", () => {
  // `rostr-node run` and the plugin actions run outside a hook must find the loop the hook started
  process.env.HERDR_PLUGIN_STATE_DIR = '/a';
  assert.equal(stateDir(), '/a'); // the default session's node: unchanged from before sessions
  process.env.HERDR_SOCKET_PATH = path.join(os.homedir(), '.config/herdr/sessions/work2/herdr.sock');
  assert.equal(stateDir(), '/a/sessions/work2');
  process.env.ROSTR_NODE_SESSION = 'other';
  assert.equal(stateDir(), '/a/sessions/other');
  process.env.ROSTR_NODE_STATE = '/b';
  assert.equal(stateDir(), '/b');
  for (const v of ['HERDR_PLUGIN_STATE_DIR', 'ROSTR_NODE_STATE', 'ROSTR_NODE_SESSION']) delete process.env[v];
  const xdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = '/x';
  assert.equal(stateDir(), '/x/herdr/plugins/rostr/sessions/work2');
  delete process.env.HERDR_SOCKET_PATH;
  assert.equal(stateDir(), '/x/herdr/plugins/rostr');
  delete process.env.XDG_STATE_HOME;
  assert.equal(stateDir(), path.join(os.homedir(), '.local/state/herdr/plugins/rostr'));
  if (xdg !== undefined) process.env.XDG_STATE_HOME = xdg;
});

test('writeJson/readJson round-trip; missing → fallback; corrupt → .corrupt + fallback', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-')), 'nested');
  process.env.ROSTR_NODE_STATE = dir;
  writeJson('bindings.json', { a: { pane_id: 'w1:p1' } });
  assert.deepEqual(readJson('bindings.json', null), { a: { pane_id: 'w1:p1' } });
  assert.ok(!fs.existsSync(path.join(dir, 'bindings.json.tmp')));
  assert.deepEqual(readJson('desired.json', { revision: 0 }), { revision: 0 });
  fs.writeFileSync(path.join(dir, 'backoff.json'), '{not json');
  assert.deepEqual(readJson('backoff.json', {}), {});
  assert.ok(fs.existsSync(path.join(dir, 'backoff.json.corrupt')));
  assert.ok(!fs.existsSync(path.join(dir, 'backoff.json')));
  delete process.env.ROSTR_NODE_STATE;
});

test('writeJson compact: one line, the same value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-'));
  process.env.ROSTR_NODE_STATE = dir;
  const value = { a: { b: [1, 2] }, c: 'x' };
  writeJson('usage.json', value, { compact: true });
  assert.equal(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'), '{"a":{"b":[1,2]},"c":"x"}');
  assert.deepEqual(readJson('usage.json', null), value);
  writeJson('usage.json', value);
  assert.match(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'), /\n/); // indented unless asked
  delete process.env.ROSTR_NODE_STATE;
});

// A process that lives until killed and whose command line ends in `args`, as a loop's does.
function standIn(...args) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', ...args]);
  return { pid: child.pid, stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }) };
}
const SOCK = '/home/alice/.config/herdr/herdr.sock';
const SOCK2 = path.join(os.homedir(), '.config/herdr/sessions/work2/herdr.sock');

test("liveLoop: only a live process that is this session's loop counts", async () => {
  process.env.ROSTR_NODE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-'));
  assert.equal(liveLoop(), null); // no loop.pid
  writeJson('loop.pid', { pid: process.pid, socket: SOCK, since: 'x' });
  assert.equal(liveLoop(), null); // alive, but this test runner is not a loop
  const mine = standIn('node/loop.js', '--socket', SOCK);
  writeJson('loop.pid', { pid: mine.pid, socket: SOCK, since: 'x' });
  assert.deepEqual(liveLoop(), { pid: mine.pid, socket: SOCK, since: 'x' });
  await mine.stop();
  assert.equal(liveLoop(), null); // dead
  // a stale loop.pid whose pid now belongs to another session's loop: not this session's
  const other = standIn('node/loop.js', '--socket', SOCK2);
  writeJson('loop.pid', { pid: other.pid, socket: SOCK, since: 'x' });
  assert.equal(liveLoop(), null);
  await other.stop();
  // `rostr-node run --session <name>` names its session
  const run = standIn('bin/rostr-node', 'run', '--session', 'work2');
  writeJson('loop.pid', { pid: run.pid, socket: SOCK, since: 'x' });
  assert.equal(liveLoop(), null);
  writeJson('loop.pid', { pid: run.pid, socket: SOCK2, since: 'x' });
  assert.equal(liveLoop()?.pid, run.pid);
  await run.stop();
  // without --session its session came from its environment, which cannot be seen: taken as this session's
  const bare = standIn('bin/rostr-node', 'run');
  writeJson('loop.pid', { pid: bare.pid, socket: SOCK, since: 'x' });
  assert.equal(liveLoop()?.pid, bare.pid);
  await bare.stop();
  delete process.env.ROSTR_NODE_STATE;
});

test('lockLoop: one loop per session; a lock whose loop is dead, or whose pid is not this session\'s loop, is taken over', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-')), 'nested');
  process.env.ROSTR_NODE_STATE = dir;
  const held = () => readJson('loop.pid', null);
  const takenOver = () => {
    const info = lockLoop(SOCK);
    assert.deepEqual([info.pid, info.socket], [process.pid, SOCK]);
    assert.deepEqual(held(), info);
  };
  takenOver(); // no lock yet
  takenOver(); // a lock naming this very process is not another loop's (a pid reused after a crash)
  const running = standIn('node/loop.js', '--socket', SOCK);
  writeJson('loop.pid', { pid: running.pid, socket: SOCK, since: 'x' });
  assert.throws(() => lockLoop(SOCK), { message: `a loop is already running (pid ${running.pid}, herdr ${SOCK})` });
  assert.equal(held().pid, running.pid);
  await running.stop();
  takenOver(); // its loop is dead
  const stranger = standIn('node/loop.js', '--socket', SOCK2);
  writeJson('loop.pid', { pid: stranger.pid, socket: SOCK, since: 'x' });
  takenOver(); // the pid is another session's loop now
  await stranger.stop();
  delete process.env.ROSTR_NODE_STATE;
});
