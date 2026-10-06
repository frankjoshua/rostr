'use strict';
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const RUN_TIMEOUT_MS = 30_000;

// The I/O a channel plug-in may do: ctx.sys (spec §7). Nothing here throws; plug-ins turn failures into states.
// run: argv without a shell. status null = could not start, timed out or killed; the reason is in stderr.
// A child that leaves a background process holding its stdout/stderr makes run wait for the timeout:
// bridges must redirect what they start (herdr-buzz's `bridge attach` does: `>"$log" 2>&1 </dev/null &`).
function run(argv, { env = process.env, timeout = RUN_TIMEOUT_MS } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { status: null, stdout: r.stdout || '', stderr: `${argv[0]}: ${r.error.code || r.error.message}` };
  return { status: r.status, stdout: r.stdout, stderr: r.status === null ? `${argv[0]}: killed by ${r.signal}` : r.stderr };
}

function readFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function writeFile(file, text) {
  try { fs.writeFileSync(file, text); return true; } catch { return false; }
}

const exists = (file) => fs.existsSync(file);

// pid 0 and negative pids would signal whole process groups: never.
const validPid = (pid) => Number.isInteger(pid) && pid > 0;

function pidAlive(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } // EPERM: alive, another user's
}

// argv joined, every word followed by a space ("a b c ").
// ponytail: Linux /proc only; on macOS this is null and a buzz bridge always reads as detached.
function cmdline(pid) {
  if (!validPid(pid)) return null;
  const raw = readFile(`/proc/${pid}/cmdline`);
  return raw ? raw.replace(/\0/g, ' ') : null;
}

const listDir = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };

module.exports = { run, readFile, writeFile, exists, listDir, pidAlive, cmdline, env: process.env, now: () => Date.now() };
