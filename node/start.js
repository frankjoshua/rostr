'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadConfig, configPath } = require('./config');
const { socketPathFor, nodeSession } = require('./herdr');
const { stateDir, statePath, liveLoop } = require('./state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOG_MAX_BYTES = 5 * 1024 * 1024;

// Start the loop of this herdr server's node. The plugin is linked once for every session on the computer, so
// each session's hooks and actions run this; each session has its own node (config file and state dir, see
// node/config.js and node/state.js), and a session without a config file has no node: nothing happens.
// replace=true (startup hook): herdr runs the hook once per server start, and a restarted or handed-off
// server keeps the same socket path, so a loop still alive is the previous server's: stop it, start fresh.
// replace=false (reconcile-now): a live loop is left alone and returned.
// The loop takes the session's lock (loop.pid) itself, so of two started at the same moment one exits.
async function startLoop({ replace, stopWaitMs = 5_000 }) {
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
    // The loop exits on SIGTERM at once, unless a herdr or bridge call blocks it (up to 30 s each): then it is
    // killed, because a second loop must never run beside it. Its state files are written atomically.
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (liveLoop()?.pid !== old.pid) break;
      try { process.kill(old.pid, signal); } catch { /* gone meanwhile */ }
      for (let waited = 0; waited < stopWaitMs && liveLoop()?.pid === old.pid; waited += 100) await sleep(100);
    }
    if (liveLoop()?.pid === old.pid) throw new Error(`the running loop (pid ${old.pid}) could not be stopped; not starting a second one`);
  }
  fs.mkdirSync(stateDir(), { recursive: true });
  const logFile = statePath('loop.log');
  // loop.log only grows: past 5 MiB it is set aside when a loop starts, one old file kept.
  try { if (fs.statSync(logFile).size > LOG_MAX_BYTES) fs.renameSync(logFile, `${logFile}.1`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const out = fs.openSync(logFile, 'a');
  // --socket is what tells this session's loop from another's by its command line (liveLoop in node/state.js);
  // the loop itself finds its herdr through HERDR_SOCKET_PATH.
  const child = spawn(process.execPath, [path.join(__dirname, 'loop.js'), '--socket', socket], {
    detached: true, stdio: ['ignore', out, out], env: { ...process.env, HERDR_SOCKET_PATH: socket },
  });
  fs.closeSync(out); // the child holds its own copy
  child.unref();
  return { pid: child.pid, socket, running: false };
}

if (require.main === module) {
  startLoop({ replace: true }).then((r) => {
    console.log(r.skipped ? `rostr: not starting: ${r.skipped}` : `rostr loop started (pid ${r.pid})`);
  }, (e) => { console.error(`rostr: ${e.message}`); process.exit(1); });
}

module.exports = { startLoop };
