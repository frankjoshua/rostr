'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function sessionMtime(sessionId, now, stat = fs.statSync) {
  if (!sessionId || !path.isAbsolute(sessionId)) return null;
  try {
    const info = stat(sessionId);
    return info.isFile() && Number.isFinite(info.mtimeMs) ? new Date(Math.min(now, info.mtimeMs)).toISOString() : null;
  } catch { return null; }
}

// When each bound omp agent's session file was last written (session_mtime): activity a status change does not
// show. omp's session id is its session file, on a host whose session ids are the agent programs' own.
function observeSessionActivity(observed, bindings, agents, now) {
  const omp = new Map(agents.filter((a) => a.kind === 'omp' && a.session_id).map((a) => [bindings[a.id]?.instance_id, a.session_id]));
  for (const inst of observed) {
    if (inst.kind !== 'omp' || !inst.session_id || inst.session_id !== omp.get(inst.id)) continue;
    const mtime = sessionMtime(inst.session_id, now);
    if (mtime) inst.session_mtime = mtime;
  }
}

function processTree(spawn = spawnSync) {
  // Include descendants that made their own process group or don't have a TTY (e.g. async jobs).
  const r = spawn('ps', ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'stat=', '-o', 'args='], {
    encoding: 'utf8', timeout: 2_000, maxBuffer: 8 << 20, env: { ...process.env, LC_ALL: 'C' },
  });
  if (r.status !== 0 || !r.stdout) return null;
  const pids = new Set(), children = new Map();
  for (const line of r.stdout.trimEnd().split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!row) return null;
    const [, pid, parent, state, command] = row;
    pids.add(+pid);
    if (state[0] === 'Z') continue;
    const siblings = children.get(+parent);
    const child = { pid: +pid, command };
    if (siblings) siblings.push(child); else children.set(+parent, [child]);
  }
  return { pids, children };
}

// Match the actual helper invocation, not arbitrary arguments containing a helper name. Inspect the
// helper's children too: a permanent Python kernel can start a non-permanent subprocess.
const isPermanentHelper = (cmd) => /^(?:(?:\S*\/)?omp|\/proc\/self\/exe) __omp_worker_js_eval_process\s*$/.test(cmd)
  || /^(?:\S*\/)?bun (?:\S*\/)?(?:cli\.ts|omp|dist\/index\.js) __omp_worker_js_eval_process\s*$/.test(cmd)
  || /^(?:\S*\/)?python(?:[\d.]+)? -u \S*\/omp-python-runner-\d+(?:-[^/\s]+)?\/runner-[\da-z]+\.py\s*$/.test(cmd);

function hasLiveJobs(tree, pid) {
  if (!tree?.pids.has(pid)) return true; // no positive proof that the verified omp still has no jobs
  const queue = [pid];
  while (queue.length) {
    for (const child of tree.children.get(queue.pop()) ?? []) {
      if (!isPermanentHelper(child.command)) return true;
      queue.push(child.pid);
    }
  }
  return false;
}

module.exports = { sessionMtime, observeSessionActivity, processTree, hasLiveJobs };
