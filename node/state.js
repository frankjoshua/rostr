'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A node's state directory: set once when the node starts, from its config (node/config.js state_dir).
// ROSTR_NODE_STATE stands in before that (tests).
let dir = null;
const useStateDir = (d) => { dir = d; };
function stateDir() {
  const d = dir || process.env.ROSTR_NODE_STATE;
  if (!d) throw new Error('the state directory is not set');
  return d;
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

// When a process started: with its pid, what tells it from a later process that got the same pid. Linux gives the
// exact tick in /proc; elsewhere `ps` gives the second. null: no such process.
function startedAt(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; // field 22, starttime
  } catch { /* no /proc here, or the process is gone */ }
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

// loop.pid is {pid, config, started, since}; the loop writes it at startup and removes it on exit. loop.lock supplies
// the process lock. Returns the pidfile while the process that wrote it is alive: a pid left by a loop that died
// may have been reused by an unrelated process, or by another node's loop, which must never be signalled or taken
// for this one.
function liveLoop() {
  const info = readJson('loop.pid', null);
  if (!Number.isInteger(info?.pid) || !info.started) return null;
  return startedAt(info.pid) === info.started ? info : null;
}

// Node's built-in SQLite supplies a process lock without a compiled addon: two starters cannot
// both remove the old pidfile and become its owner. The OS releases the lock even on SIGKILL or a crash.
// config: the node's config file, which says whose loop this is.
const locks = new Map();
function lockLoop(config) {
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
      throw new Error(owner ? `a loop is already running (pid ${owner.pid}, ${owner.config})` : 'a loop is already starting');
    }
    locks.set(file, lock);
  }
  const info = { pid: process.pid, config, started: startedAt(process.pid), since: new Date().toISOString() };
  const text = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  fs.writeFileSync(mine, JSON.stringify(info, null, 1));
  try {
    for (let tries = 0; ; tries++) {
      try { fs.linkSync(mine, file); return info; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const seen = text(file);
      const owner = liveLoop();
      if (owner && owner.pid !== process.pid) throw new Error(`a loop is already running (pid ${owner.pid}, ${owner.config})`);
      if (tries === 5) throw new Error(`could not take ${file}: other loops keep taking it`);
      if (seen !== null && text(file) === seen) fs.rmSync(file, { force: true }); // still the lock found stale
    }
  } finally { fs.rmSync(mine, { force: true }); }
}

module.exports = { useStateDir, stateDir, statePath, readJson, writeJson, startedAt, liveLoop, lockLoop };
