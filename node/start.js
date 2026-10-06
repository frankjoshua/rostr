'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadConfig } = require('./config');
const { socketPathFor } = require('./herdr');
const { stateDir, statePath, writeJson, liveLoop } = require('./state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start the loop for this herdr server. Only for node.toml's herdr_session: the plugin is linked once for
// every session on the computer (herdr keeps plugins and their state dir outside the session).
// replace=true (startup hook): herdr runs the hook once per server start, and a restarted or handed-off
// server keeps the same socket path, so a loop still alive is the previous server's: stop it, start fresh.
// replace=false (reconcile-now): a live loop is left alone and returned.
async function startLoop({ replace }) {
  const cfg = loadConfig();
  const socket = path.resolve(process.env.HERDR_SOCKET_PATH || socketPathFor(cfg.herdr_session));
  if (socket !== path.resolve(socketPathFor(cfg.herdr_session))) {
    return { skipped: `herdr server ${socket} is not herdr_session "${cfg.herdr_session}" in ${cfg.file}` };
  }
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
