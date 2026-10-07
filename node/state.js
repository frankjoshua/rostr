'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { nodeSession } = require('./herdr');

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

// Atomic: a crash mid-write leaves the old file, never half a file.
function writeJson(name, obj) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = statePath(name);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}

// loop.pid is {pid, socket, since}. Returns it while that pid is alive AND is a rostr loop (a stale
// pidfile's pid may have been reused by an unrelated process, which start.js must never signal).
function liveLoop() {
  const info = readJson('loop.pid', null);
  if (!Number.isInteger(info?.pid)) return null;
  try { process.kill(info.pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; }
  const args = spawnSync('ps', ['-o', 'args=', '-p', String(info.pid)], { encoding: 'utf8' }).stdout || '';
  return /node\/loop\.js|rostr-node run/.test(args) ? info : null;
}

module.exports = { stateDir, statePath, readJson, writeJson, liveLoop };
