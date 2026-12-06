'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadConfig } = require('./config');
const { useStateDir, stateDir, statePath, liveLoop } = require('./state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOG_MAX_BYTES = 5 * 1024 * 1024;

// Start the loop of one node (its config file) in the background, its output in loop.log of its state directory.
// replace=true: a loop still alive is stopped first and a fresh one started (a host's startup hook: the loop left
// by the host's previous run). replace=false: a live loop is left alone and returned.
// The loop takes the node's lock (loop.pid) itself, so of two started at the same moment one exits.
async function startLoop({ config, replace, stopWaitMs = 5_000 }) {
  const cfg = loadConfig(config); // a broken config fails here, in the caller's view, rather than in loop.log
  useStateDir(cfg.state_dir);
  const old = liveLoop();
  if (old && !replace) return { ...old, running: true };
  if (old) {
    // The loop exits on SIGTERM at once, unless a host or bridge call blocks it (up to 30 s each): then it is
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
  const child = spawn(process.execPath, [path.join(__dirname, 'loop.js'), '--config', cfg.file], {
    detached: true, stdio: ['ignore', out, out], env: process.env,
  });
  fs.closeSync(out); // the child holds its own copy
  child.unref();
  return { pid: child.pid, config: cfg.file, running: false };
}

module.exports = { startLoop };
