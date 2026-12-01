'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCREEN = require.resolve('./sleep-screen');
const SCREEN_TITLE = 'rostr-sleep:';
const WAKE_REASONS = new Set(['input', 'activity', 'policy_changed']);
const wakePath = (desiredPath, id) => path.join(path.dirname(desiredPath), `wake-${id}.json`);
const infoFor = (cli, pane) => cli(['pane', 'process-info', '--pane', pane], { timeout: 2_000 }).process_info;

function foreground(info, identifies) {
  if (!info?.shell_pid || !info.foreground_process_group_id || info.foreground_process_group_id === info.shell_pid) return null;
  const matches = (info.foreground_processes ?? []).filter((p) => Number.isInteger(p.pid) && p.pid > 1 && p.pid !== info.shell_pid && identifies(p));
  return matches.length === 1 ? matches[0] : null;
}

const ompProcess = (info) => foreground(info, (p) => {
  const { argv } = p;
  if ((argv?.length === 2 || argv?.length === 3) && argv.at(-1) === '__omp_worker_js_eval_process') return false;
  return p.name === 'omp' || path.basename(argv?.[0] ?? p.argv0 ?? '') === 'omp'
    || (/^(?:node|bun)$/.test(p.name) && path.basename(argv?.[1] ?? '') === 'omp');
});

function screenProcess(info, desiredPath, id) {
  return foreground(info, ({ argv }) => argv?.[1] === SCREEN && argv[2] === desiredPath && argv[3] === id);
}

function observeScreens(observed, bindings, desired, desiredPath, run = execFileSync) {
  const titled = new Map();
  for (const pane of observed) {
    if (!pane.terminal_title?.startsWith(SCREEN_TITLE)) continue;
    const pid = pane.terminal_title.slice(SCREEN_TITLE.length);
    if (!/^[1-9]\d{0,9}$/.test(pid) || Number(pid) <= 1 || Number(pid) > 0x7fffffff) continue;
    titled.set(pid, titled.has(pid) ? null : pane);
  }
  if (!titled.size) return;

  const agents = new Map(desired.agents.filter((a) => a.asleep_at || a.last_wake_at).map((a) => [a.id, a]));
  if (!agents.size) return;
  let processes;
  try {
    processes = run('ps', ['-ww', '-p', [...titled.keys()].join(','), '-o', 'pid=', '-o', 'stat=', '-o', 'command='], {
      encoding: 'utf8', timeout: 2_000,
    });
  } catch (e) {
    // ps exits 1 with no output when every marked process has already gone away.
    if (!(e.status === 1 && !e.stderr?.trim() && !e.stdout?.trim())) {
      for (const pane of observed) {
        if (pane.terminal_title?.startsWith(SCREEN_TITLE) && titled.has(pane.terminal_title.slice(SCREEN_TITLE.length))) {
          pane.sleep_probe_failed = true;
        }
      }
    }
    return; // A terminal title can outlive the process that set it.
  }
  const prefix = `${process.execPath} ${SCREEN} ${desiredPath} `;
  for (const line of processes.split('\n')) {
    const row = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    const pane = row && titled.get(row[1]);
    if (!pane || !row[2].includes('+') || /^[TXZ]/.test(row[2]) || !row[3].startsWith(prefix)) continue;
    const [id, asleepAt] = row[3].slice(prefix.length).split(' ', 2);
    const agent = agents.get(id);
    if (!agent || !Number.isFinite(Date.parse(asleepAt)) || (agent.asleep_at && asleepAt !== agent.asleep_at)) continue;
    const binding = bindings[id] || desired.bindings?.[id];
    const terminal = binding?.terminal_id || agent.sleep_terminal_id;
    if (terminal ? pane.terminal_id !== terminal : pane.pane_id !== binding?.pane_id) continue;
    Object.assign(pane, { kind: null, agent_name: null, agent_status: 'asleep', session_id: null,
      sleep_screen: { agent_id: id, asleep_at: asleepAt } });
  }
}

// The PTY process and the loop have independent lifetimes. Keep a wake until desired echoes it;
// no server request or loop process is needed before the screen can exec omp.
function writeWake(desiredPath, id, asleepAt, reason, wokeAt = new Date().toISOString()) {
  const wake = { asleep_at: asleepAt, woke_at: wokeAt, reason };
  const file = wakePath(desiredPath, id);
  const tmp = `${file}.${process.pid}.tmp`;
  const dir = fs.openSync(path.dirname(file), 'r');
  try {
    fs.writeFileSync(tmp, JSON.stringify(wake), { mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
    fs.rmSync(tmp, { force: true });
  }
  return wake;
}

function readWakes(desiredPath, agents) {
  const asleep = new Map(agents.filter((a) => a.asleep_at).map((a) => [a.id, a.asleep_at]));
  const wakes = {};
  for (const file of fs.readdirSync(path.dirname(desiredPath))) {
    const id = /^wake-([\da-f-]{36})\.json$/.exec(file)?.[1];
    if (!id) continue;
    const filePath = wakePath(desiredPath, id);
    let wake;
    try {
      wake = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') continue; // failed exec may retract a marker concurrently
      throw e;
    }
    const reason = wake.reason ?? 'input'; // before markers included a reason
    if (asleep.has(id) && wake.asleep_at === asleep.get(id) && Number.isFinite(Date.parse(wake.woke_at))
      && WAKE_REASONS.has(reason)) wakes[id] = { ...wake, reason };
    else fs.rmSync(filePath, { force: true });
  }
  return wakes;
}

module.exports = { SCREEN, SCREEN_TITLE, infoFor, ompProcess, screenProcess, observeScreens, wakePath, writeWake, readWakes };
