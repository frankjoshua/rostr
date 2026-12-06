'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-hook-'));
process.env.HOME = home;
for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'ROSTR_NODE_CONFIG', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'HERDR_PLUGIN_STATE_DIR']) delete process.env[v];
process.env.ROSTR_NODE_STATE = path.join(home, 'state');
const { startSessionLoop } = require('./startup');

const rostr = path.join(home, '.config/rostr');
const herdrSocket = (session) => path.join(home, '.config/herdr', session === 'default' ? '' : `sessions/${session}`, 'herdr.sock');
const config = (name, host) => {
  fs.mkdirSync(rostr, { recursive: true });
  fs.writeFileSync(path.join(rostr, name), `server = "http://127.0.0.1:1"\nnode_id = "n"\naccepted_spaces = []\n${host}`);
};
// What a plugin hook of that herdr session runs with.
const inSession = async (session, fn) => {
  process.env.HERDR_SOCKET_PATH = herdrSocket(session);
  try { return await fn(); } finally { delete process.env.HERDR_SOCKET_PATH; }
};

test('the plugin is linked for every herdr session: a session without a config file has no node, and nothing is started', async () => {
  assert.deepEqual(await inSession('default', () => startSessionLoop({ replace: true })),
    { skipped: `no rostr node for herdr session "default" (${path.join(rostr, 'node.toml')} does not exist)` });
  assert.deepEqual(await inSession('work2', () => startSessionLoop({ replace: true })),
    { skipped: `no rostr node for herdr session "work2" (${path.join(rostr, 'node.work2.toml')} does not exist)` });
  assert.ok(!fs.existsSync(process.env.ROSTR_NODE_STATE));
});

test('a hook of another herdr server than the session named is left alone; a file that serves another host is an error', async () => {
  config('node.work2.toml', '[host]\ntype = "herdr"\n'); // says it serves the default session
  process.env.ROSTR_NODE_SESSION = 'work2';
  try {
    assert.deepEqual(await inSession('default', () => startSessionLoop({ replace: true })),
      { skipped: `herdr server ${herdrSocket('default')} is not herdr session "work2" (ROSTR_NODE_SESSION)` });
  } finally { delete process.env.ROSTR_NODE_SESSION; }
  await assert.rejects(inSession('work2', () => startSessionLoop({ replace: true })),
    { message: `${path.join(rostr, 'node.work2.toml')} is not the config of herdr session "work2": its [host] is herdr session "default"` });
  assert.ok(!fs.existsSync(process.env.ROSTR_NODE_STATE)); // no loop, no log
});

test('a broken config fails in the hook, where herdr shows it, not in loop.log', async () => {
  config('node.toml', '[host]\ntype = "herdr"\nsocket = "/x"\n');
  await assert.rejects(inSession('default', () => startSessionLoop({ replace: true })), /node\.toml: .*host: unknown key "socket"/);
  assert.ok(!fs.existsSync(process.env.ROSTR_NODE_STATE));
});
