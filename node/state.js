'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { nodeSession, socketPathFor } = require('./herdr');

// Plugin hooks get HERDR_PLUGIN_STATE_DIR, the same for every herdr session. Outside a hook (`rostr-node run`, a
// terminal) the default is that directory, by herdr's rule ($XDG_STATE_HOME or ~/.local/state, then
// herdr/plugins/<plugin id>), so both see one loop.pid. The default session's node keeps its files there; the
// node of any other session in sessions/<session> below it. ROSTR_NODE_STATE overrides it (tests).
function stateDir() {
  if (process.env.ROSTR_NODE_STATE) return process.env.ROSTR_NODE_STATE;
  const plugin = process.env.HERDR_PLUGIN_STATE_DIR
    || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'herdr/plugins/rostr');
  const session = nodeSession();
  return session === 'default' ? plugin : path.join(plugin, 'sessions', session);
}
const statePath = (name) => path.join(stateDir(), name);

// Missing file → fallback. Corrupt file → keep the evidence as <name>.corrupt, log, then fallback.
function readJson(name, fallback) {
  const file = statePath(name);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  try { return JSON.parse(text); } catch (e) {
    fs.renameSync(file, `${file}.corrupt`);
    console.error(`${file} is not valid JSON (${e.message}); moved to ${name}.corrupt and using the default`);
    return fallback;
  }
}

// Atomic: a crash mid-write leaves the old file, never half a file. compact: no indentation (a big file).
function writeJson(name, obj, { compact = false } = {}) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = statePath(name);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj, null, compact ? 0 : 1));
  fs.renameSync(`${file}.tmp`, file);
}

// loop.pid is {pid, socket, since}; the loop writes it at startup and removes it on exit. loop.lock supplies the
// process lock. Returns the pidfile while its pid is alive AND is this session's loop: a pid left by a loop that died may
// have been reused by an unrelated process, or by another session's loop, which must never be signalled or
// taken for this one. A loop is told by its command line: start.js starts `node/loop.js --socket <its herdr
// socket>`; `rostr-node run --session <name>` names its session, and without --session its session came from its
// environment, which cannot be seen, so it is taken as this session's.
function liveLoop() {
  const info = readJson('loop.pid', null);
  if (!Number.isInteger(info?.pid)) return null;
  try { process.kill(info.pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; }
  const args = (spawnSync('ps', ['-o', 'args=', '-p', String(info.pid)], { encoding: 'utf8' }).stdout || '').trim();
  const plugin = /node\/loop\.js(?: --socket (.+))?$/.exec(args);
  const run = /rostr-node run(?: --session (\S+))?$/.exec(args);
  const socket = plugin ? plugin[1] : run?.[1] ? path.resolve(socketPathFor(run[1])) : undefined;
  return (plugin || run) && (socket === undefined || socket === info.socket) ? info : null;
}

// Node's built-in SQLite supplies a process lock without a compiled addon: two starters cannot
// both remove the old pidfile and become its owner. The OS releases the lock even on SIGKILL or a crash.
const locks = new Map();
function lockLoop(socket) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = statePath('loop.pid'), mine = `${file}.${process.pid}`;
  if (!locks.has(file)) {
    const lock = new (require('node:sqlite').DatabaseSync)(statePath('loop.lock'));
    // Concurrent openers briefly hold shared locks before either can become exclusive. Without a busy handler
    // both can lose that promotion and exit, leaving no loop. A live owner's lock still refuses this starter.
    try { lock.exec('PRAGMA busy_timeout = 1000; BEGIN EXCLUSIVE'); } catch (e) {
      lock.close();
      if (e.errcode !== 5) throw e; // SQLITE_BUSY
      const owner = liveLoop();
      throw new Error(owner ? `a loop is already running (pid ${owner.pid}, herdr ${owner.socket})` : 'a loop is already starting');
    }
    locks.set(file, lock);
  }
  const info = { pid: process.pid, socket, since: new Date().toISOString() };
  const text = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  fs.writeFileSync(mine, JSON.stringify(info, null, 1));
  try {
    for (let tries = 0; ; tries++) {
      try { fs.linkSync(mine, file); return info; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const seen = text(file);
      const owner = liveLoop();
      if (owner && owner.pid !== process.pid) throw new Error(`a loop is already running (pid ${owner.pid}, herdr ${owner.socket})`);
      if (tries === 5) throw new Error(`could not take ${file}: other loops keep taking it`);
      if (seen !== null && text(file) === seen) fs.rmSync(file, { force: true }); // still the lock found stale
    }
  } finally { fs.rmSync(mine, { force: true }); }
}

module.exports = { stateDir, statePath, readJson, writeJson, liveLoop, lockLoop };
