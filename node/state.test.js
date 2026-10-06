const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stateDir, readJson, writeJson } = require('./state');

test("state dir: HERDR_PLUGIN_STATE_DIR, then ROSTR_NODE_STATE, then herdr's state dir for the rostr plugin", () => {
  // `rostr-node run` and the plugin actions run outside a hook must find the loop the hook started
  process.env.HERDR_PLUGIN_STATE_DIR = '/a';
  process.env.ROSTR_NODE_STATE = '/b';
  assert.equal(stateDir(), '/a');
  delete process.env.HERDR_PLUGIN_STATE_DIR;
  assert.equal(stateDir(), '/b');
  delete process.env.ROSTR_NODE_STATE;
  const xdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = '/x';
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
