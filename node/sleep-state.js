'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { wakePath } = require('./sleep-screen');

const SCREEN = require.resolve('./sleep-screen');
const infoFor = (cli, pane) => cli(['pane', 'process-info', '--pane', pane], { timeout: 2_000 }).process_info;

function foreground(info, identifies) {
  if (!info?.shell_pid || !info.foreground_process_group_id || info.foreground_process_group_id === info.shell_pid) return null;
  const matches = (info.foreground_processes ?? []).filter((p) => Number.isInteger(p.pid) && p.pid > 1 && p.pid !== info.shell_pid && identifies(p));
  return matches.length === 1 ? matches[0] : null;
}

const ompProcess = (info) => foreground(info, (p) => p.name === 'omp' || path.basename(p.argv?.[0] ?? p.argv0 ?? '') === 'omp'
  || (/^(?:node|bun)$/.test(p.name) && path.basename(p.argv?.[1] ?? '') === 'omp'));

function screenProcess(info, desiredPath, id) {
  return foreground(info, ({ argv }) => argv?.[1] === SCREEN && argv[2] === desiredPath && argv[3] === id);
}

function observeScreens(cli, observed, bindings, desired, desiredPath) {
  const byPane = new Map(observed.map((p) => [p.pane_id, p]));
  const byTerminal = new Map(observed.filter((p) => p.terminal_id).map((p) => [p.terminal_id, p]));
  for (const agent of desired.agents) {
    if (!agent.asleep_at && !agent.last_wake_at) continue;
    const b = bindings[agent.id] || desired.bindings?.[agent.id];
    const p = byTerminal.get(b?.terminal_id || agent.sleep_terminal_id) || byPane.get(b?.pane_id);
    if (!p || (p.kind && !agent.asleep_at)) continue;
    let screen;
    try { screen = screenProcess(infoFor(cli, p.pane_id), desiredPath, agent.id); }
    catch (e) { if (e.code === 'pane_not_found') continue; throw e; }
    if (!screen) continue;
    Object.assign(p, { kind: null, agent_name: null, agent_status: 'asleep', session_id: null,
      sleep_screen: { agent_id: agent.id, asleep_at: screen.argv[4] } });
  }
}

// The PTY process and the loop have independent lifetimes. Keep a wake until desired echoes it;
// no server request or loop process is needed before the screen can exec omp.
function readInputWakes(desiredPath, agents) {
  const asleep = new Map(agents.filter((a) => a.asleep_at).map((a) => [a.id, a.asleep_at]));
  const wakes = {};
  for (const file of fs.readdirSync(path.dirname(desiredPath))) {
    const id = /^wake-([\da-f-]{36})\.json$/.exec(file)?.[1];
    if (!id) continue;
    const filePath = wakePath(desiredPath, id);
    const wake = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (wake.asleep_at === asleep.get(id) && Number.isFinite(Date.parse(wake.woke_at))) wakes[id] = wake;
    else fs.rmSync(filePath, { force: true });
  }
  return wakes;
}

module.exports = { SCREEN, infoFor, ompProcess, screenProcess, observeScreens, readInputWakes };
