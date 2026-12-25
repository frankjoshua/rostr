'use strict';
// What the engine may ask of herdr besides sleep (node/execute.js): launch an agent in a pane, rename it, relabel
// its workspace, close its pane. Each does the thing and says what happened; bindings, backoff and results are the
// engine's.
const fs = require('node:fs');
const path = require('node:path');
const { idSuffixed } = require('./names');
const { sessionFor, isFreeShell } = require('./observe');

const EXITED = Symbol('exited');

function processMatchesKind(p, kind) {
  const { argv } = p;
  if (kind === 'omp' && (argv?.length === 2 || argv?.length === 3) && argv.at(-1) === '__omp_worker_js_eval_process') return false;
  const base = (s) => path.basename(String(s || '')).replace(/^-/, '').replace(/\.exe$/i, '').toLowerCase();
  if (base(p.name) === kind || base(argv?.[0] ?? p.argv0) === kind) return true;
  if (/^(?:node|bun)$/.test(base(p.name)) && base(argv?.[1]) === kind) return true;
  return false;
}

function foregroundHasKind(info, kind) {
  if (!Number.isInteger(info?.shell_pid) || info.shell_pid <= 0) return false;
  if (!info.foreground_process_group_id || info.foreground_process_group_id === info.shell_pid) return false;
  return (info.foreground_processes || []).some((p) => Number.isInteger(p?.pid) && p.pid > 1 && p.pid !== info.shell_pid && processMatchesKind(p, kind));
}

const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
// One shell line for `pane run`. `env K=V cmd`: the variables reach the agent only and do not linger in
// the pane's shell, which a later launch may reuse with another profile. No `exec`: when the agent exits
// the pane falls back to its shell and becomes a free pane again.
function shellLine(argv, env = {}) {
  const vars = Object.entries(env).map(([k, v]) => q(`${k}=${v}`));
  return [...(vars.length ? ['env', ...vars] : []), ...argv.map(q)].join(' ');
}

// The panes and workspaces a pass places agents in: its snapshot, plus what this pass created or used.
const placing = (pass) => (pass.scratch.placing ??= {
  panes: pass.snapshot.instances.map((p) => ({ id: p.id, workspace_id: p.workspace_id, cwd: p.cwd, kind: p.kind })),
  workspaces: pass.snapshot.workspaces.map((w) => ({ ...w })),
  used: new Set(), // panes launched into during this pass
});

// cli: cli.js's; screenIn(info, agentId): whether a pane's foreground job (its process-info) is rostr's sleep
// screen for the agent (sleep.js), which a close may end like a free shell. `place` is for sleep.js.
function herdrActions({ cli, screenIn = () => false, folderExists = fs.existsSync }) {
  // spec §6.5: workspace → free shell pane (or split) → pane run → wait for detection → rename.
  // placement: where to (a sleep or wake that ends in a launch stays in its pane); otherwise placeFor decides.
  async function launch(a, pass, placement) {
    if (pass.expired(pass.agent(a.id) || a)) return undefined;
    // A launch herdr never detected (a wrapper it does not know, a kind that is not the profile's program) left
    // its program running: starting it again on every retry would pile up copies.
    const left = pass.backoff(a.id)?.instance_id;
    if (left && stillBusy(a.id, left, pass)) return { failed: `the program started in ${left} is still running, undetected by herdr`, instance_id: left, running: true };
    const placed = placement ? { ...placement, reused: true } : placeFor(a, pass);
    const { workspace_id, pane_id, reused } = placed;
    placing(pass).used.add(pane_id);
    // When launching into a reused pane (or after a failed resume attempt in the same pane), herdr may retain a
    // stale agent entry from an earlier occupant. Check beforehand so waitForAgent requires positive foreground
    // process evidence rather than accepting the stale entry.
    const hasStale = () => {
      try { return (cli(['agent', 'list']).agents || []).some((x) => x.pane_id === pane_id && x.agent === a.kind); } catch { return true; }
    };
    const stale = reused ? hasStale() : false;
    const tail = a.resume_args ?? [];
    let agent;
    let fresh = false;
    try {
      agent = await run(pane_id, a.argv, a, pass, stale);
      // A resume of a session the agent never saved (e.g. never prompted) exits at once (`claude --resume`
      // prints "No conversation found"), and so may a continue with nothing to continue: start fresh in the
      // same pane instead of failing forever. Re-check stale in case the failed resume left a stale agent entry.
      if (agent === EXITED && tail.length > 0) {
        fresh = true;
        pass.log(`${tail.join(' ')} for ${a.id} exited; starting fresh`);
        agent = await run(pane_id, a.argv.slice(0, -tail.length), a, pass, stale || hasStale());
      }
    } catch (e) {
      return { failed: e.message, instance_id: pane_id, running: true };
    }
    if (agent === EXITED) return { failed: `${a.kind} exited before herdr detected it`, instance_id: pane_id };
    if (!agent) return { failed: `no ${a.kind} agent detected within ${Math.round(pass.waitMs / 1000)} s`, instance_id: pane_id, running: true };
    let name = null; // a refused rename must not undo a running agent; the next pass renames again
    try { if (!pass.expired(pass.agent(a.id) || a)) name = renameAgent(pane_id, a.name, a.id).name; } catch (e) { pass.log(`rename ${a.id} failed: ${e.message}`); }
    return { instance_id: pane_id, workspace_id, name, session_id: sessionFor(agent.agent_session, agent.agent), fresh };
  }

  async function run(paneId, argv, a, pass, stale) {
    if (pass.expired(pass.agent(a.id) || a)) return EXITED;
    cli(['pane', 'run', paneId, shellLine(argv, a.env)]);
    return waitForAgent(paneId, a.kind, pass, stale); // a kind is the name herdr detects the program by
  }

  // Closed since → not busy. A pane herdr cannot answer for is taken as busy: the next retry looks again.
  function stillBusy(agentId, paneId, pass) {
    if (Object.entries(pass.bindings()).some(([id, b]) => id !== agentId && b.instance_id === paneId)) return false;
    if (!placing(pass).panes.some((p) => p.id === paneId)) return false;
    try { return !isFreeShell(cli(['pane', 'process-info', '--pane', paneId]).process_info); } catch { return true; }
  }

  // A free shell pane of the workspace in the agent's folder, else a new pane. Never a pane bound to another
  // agent (one that quit there and is held): that agent would claim the pane, and with it this agent's session.
  // herdr opens a pane for a missing folder in the home folder instead: never the agent's place, so every pass
  // would open another one.
  function placeFor(a, pass) {
    if (!folderExists(a.cwd)) throw new Error(`folder ${a.cwd} does not exist`);
    const { panes, workspaces, used } = placing(pass);
    const ws = workspaces.find((w) => w.label === a.workspace_label);
    if (!ws) {
      const r = cli(['workspace', 'create', '--cwd', a.cwd, '--label', a.workspace_label, '--no-focus']);
      const created = { workspace_id: r.workspace.workspace_id, pane_id: r.root_pane.pane_id };
      workspaces.push({ workspace_id: created.workspace_id, label: a.workspace_label });
      panes.push({ id: created.pane_id, workspace_id: created.workspace_id, cwd: a.cwd, kind: null });
      return created; // a new workspace's root pane is a fresh shell in cwd
    }
    const taken = new Set(Object.entries(pass.bindings()).filter(([id]) => id !== a.id).map(([, b]) => b.instance_id));
    const inWs = panes.filter((p) => p.workspace_id === ws.workspace_id);
    for (const p of inWs) {
      if (p.kind || p.cwd !== a.cwd || used.has(p.id) || taken.has(p.id)) continue;
      if (isFreeShell(cli(['pane', 'process-info', '--pane', p.id]).process_info)) return { workspace_id: ws.workspace_id, pane_id: p.id, reused: true };
    }
    if (!inWs.length) throw new Error(`workspace ${ws.workspace_id} has no panes`);
    const r = cli(['pane', 'split', inWs[0].id, '--direction', 'right', '--cwd', a.cwd, '--no-focus']);
    panes.push({ id: r.pane.pane_id, workspace_id: ws.workspace_id, cwd: a.cwd, kind: null });
    return { workspace_id: ws.workspace_id, pane_id: r.pane.pane_id, reused: false };
  }

  // ponytail: polls `agent list` every pollMs (3 s) instead of listening for pane.agent_detected; the loop already
  // holds the event socket and a second subscriber per launch buys nothing at this rate.
  // Returns the agent, EXITED when the pane's shell owns the foreground again, or null on timeout.
  // When `stale` is true (herdr already reported this kind on the reused pane before `pane run`), require positive
  // foreground process evidence so a prompt hook or missing process-info cannot produce a false detection.
  async function waitForAgent(paneId, kind, pass, stale = false) {
    for (let waited = 0; ; waited += pass.pollMs) {
      const found = (cli(['agent', 'list']).agents || []).find((x) => x.pane_id === paneId && x.agent === kind);
      let info = null;
      if (found || waited > 0) {
        try { info = cli(['pane', 'process-info', '--pane', paneId])?.process_info ?? null; } catch { info = null; }
      }
      if (found && (stale ? foregroundHasKind(info, kind) : !isFreeShell(info))) return found;
      if (waited > 0 && isFreeShell(info)) return EXITED;
      if (waited >= pass.waitMs) return null;
      await pass.sleep(pass.pollMs);
    }
  }

  // herdr refuses a name another live agent holds (agent_name_taken); then use the id-suffixed form.
  function renameAgent(paneId, name, id) {
    try {
      cli(['agent', 'rename', paneId, name]);
      return { name };
    } catch (e) {
      const fallback = idSuffixed(name, id);
      if (e.code !== 'agent_name_taken' || fallback === name) throw e;
      cli(['agent', 'rename', paneId, fallback]);
      return { name: fallback, reason: 'agent_name_taken' };
    }
  }

  function relabel(a, pass) {
    cli(['workspace', 'rename', a.workspace_id, a.label]);
    for (const w of placing(pass).workspaces) if (w.workspace_id === a.workspace_id) w.label = a.label;
  }

  // The engine verified that the pane is the expired agent's. A pane that shows no agent is closed only as a free
  // shell or the agent's own sleep screen, never with unrelated work in its foreground.
  function close(a, inst, pass) {
    if (!inst.kind) {
      const info = cli(['pane', 'process-info', '--pane', inst.id], { timeout: 2_000 }).process_info;
      if (!isFreeShell(info) && !screenIn(info, a.id)) throw new Error(`pane ${inst.id} has unrelated foreground work`);
    }
    pass.closing(a);
    cli(['pane', 'close', inst.id]);
  }

  return { launch, rename: (a) => renameAgent(a.instance_id, a.name, a.id), relabel, close, place: placeFor };
}

module.exports = { herdrActions, shellLine, isFreeShell, placing };
