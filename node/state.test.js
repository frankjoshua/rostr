const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stateDir, readJson, writeJson } = require('./state');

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

test('liveLoop: only a live process that is a rostr loop counts', async () => {
  const { spawn } = require('node:child_process');
  const { liveLoop } = require('./state');
  process.env.ROSTR_NODE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-'));
  assert.equal(liveLoop(), null); // no loop.pid
  writeJson('loop.pid', { pid: process.pid, socket: '/s', since: 'x' });
  assert.equal(liveLoop(), null); // alive, but this test runner is not a loop
  const fake = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'node/loop.js']);
  writeJson('loop.pid', { pid: fake.pid, socket: '/s', since: 'x' });
  assert.deepEqual(liveLoop(), { pid: fake.pid, socket: '/s', since: 'x' });
  fake.kill();
  await new Promise((r) => fake.on('exit', r));
  assert.equal(liveLoop(), null); // dead
  delete process.env.ROSTR_NODE_STATE;
});
