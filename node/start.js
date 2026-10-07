'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadConfig, configPath } = require('./config');
const { socketPathFor, nodeSession } = require('./herdr');
const { stateDir, statePath, writeJson, liveLoop } = require('./state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start the loop of this herdr server's node. The plugin is linked once for every session on the computer, so
// each session's hooks and actions run this; each session has its own node (config file and state dir, see
// node/config.js and node/state.js), and a session without a config file has no node: nothing happens.
// replace=true (startup hook): herdr runs the hook once per server start, and a restarted or handed-off
// server keeps the same socket path, so a loop still alive is the previous server's: stop it, start fresh.
// replace=false (reconcile-now): a live loop is left alone and returned.
async function startLoop({ replace }) {
  const session = nodeSession();
  const file = configPath(session);
  if (!fs.existsSync(file)) return { skipped: `no rostr node for herdr session "${session}" (${file} does not exist)` };
  const socket = path.resolve(socketPathFor(session));
  if (process.env.HERDR_SOCKET_PATH && path.resolve(process.env.HERDR_SOCKET_PATH) !== socket) {
    return { skipped: `herdr server ${process.env.HERDR_SOCKET_PATH} is not herdr session "${session}" (ROSTR_NODE_SESSION)` };
  }
  loadConfig(file, session); // a broken config fails here, in herdr's view, rather than in loop.log
  const old = liveLoop();
  if (old && !replace) return { ...old, running: true };
  if (old) {
    process.kill(old.pid, 'SIGTERM');
    for (let i = 0; i < 50 && liveLoop(); i++) await sleep(100); // ≤ 5 s; the loop exits on SIGTERM at once
  }
  fs.mkdirSync(stateDir(), { recursive: true });
  const out = fs.openSync(statePath('loop.log'), 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'loop.js')], {
    detached: true, stdio: ['ignore', out, out], env: { ...process.env, HERDR_SOCKET_PATH: socket },
  });
  fs.closeSync(out); // the child holds its own copy
  child.unref();
  const info = { pid: child.pid, socket, since: new Date().toISOString() };
  writeJson('loop.pid', info);
  return { ...info, running: false };
}

if (require.main === module) {
  startLoop({ replace: true }).then((r) => {
    console.log(r.skipped ? `rostr: not starting: ${r.skipped}` : `rostr loop started (pid ${r.pid})`);
  }, (e) => { console.error(`rostr: ${e.message}`); process.exit(1); });
}

module.exports = { startLoop };
