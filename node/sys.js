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

// Blocks this thread: only for a plug-in's short waits inside a pass (e.g. a bridge coming up).
const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => { Atomics.wait(SLEEPER, 0, 0, ms); };

module.exports = { run, readFile, sleep, env: process.env, now: () => Date.now() };
