'use strict';
const { KINDS } = require('../shared/kinds');
const { idSuffixed } = require('../shared/names');
const { sessionFor } = require('./observe');

const DETECT_WAIT_MS = 90_000, DETECT_POLL_MS = 3_000;    // spec §6.5: wait ≤ 90 s for detection
const BACKOFF_BASE_MS = 30_000, BACKOFF_MAX_MS = 600_000; // spec §6.5: exponential, max 10 min
const HOLD_MS = 20_000; // an agent that quit in a pane left open: time for a person to restart it there
const EXITED = Symbol('exited');

const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
// One shell line for `pane run`. `env K=V cmd`: the variables reach the agent only and do not linger in
// the pane's shell, which a later launch may reuse with another profile. No `exec`: when the agent exits
// the pane falls back to its shell and becomes a free pane again.
function shellLine(argv, env = {}) {
  const vars = Object.entries(env).map(([k, v]) => q(`${k}=${v}`));
  return [...(vars.length ? ['env', ...vars] : []), ...argv.map(q)].join(' ');
}

// herdr's own "available shell" rule (src/platform/mod.rs): the shell leads the foreground job, alone.
const isFreeShell = (info) => info?.shell_pid != null && info.foreground_process_group_id === info.shell_pid
  && (info.foreground_processes || []).every((p) => p.pid === info.shell_pid);

// Execute reconcile actions in order. ctx: { cli, observed, workspaces, desired, bindings, backoff,
// clock, sleep, waitMs, pollMs, holdMs, log }. observed/workspaces are this pass's snapshot (raw, not exit-adjusted).
// Returns { bindings, backoff, sessions: [{agent_id, session_id}], results: [{agent_id, type, detail}] }.
async function applyActions(actions, ctx) {
  const {
    cli, clock = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
    waitMs = DETECT_WAIT_MS, pollMs = DETECT_POLL_MS, holdMs = HOLD_MS,
  } = ctx;
  const out = { bindings: { ...ctx.bindings }, backoff: { ...ctx.backoff }, sessions: [], results: [] };
  const sessionOf = new Map((ctx.desired || []).map((d) => [d.id, d.session_id ?? null]));
  const panes = ctx.observed.map((p) => ({ pane_id: p.pane_id, workspace_id: p.workspace_id, cwd: p.cwd, kind: p.kind }));
  const workspaces = ctx.workspaces.map((w) => ({ ...w }));
  const used = new Set(); // panes launched into during this call
  const result = (agent_id, type, detail) => out.results.push({ agent_id, type, detail });

  for (const a of actions) {
    try {
      if (a.type === 'unbind') delete out.bindings[a.id];
      else if (a.type === 'hold') {
        const b = out.backoff[a.id];
        out.backoff[a.id] = { until: Math.max(b?.until || 0, clock() + holdMs), fails: b?.fails || 0, held: true };
      } else if (a.type === 'release') delete out.backoff[a.id];
      else if (a.type === 'bind') out.bindings[a.id] = { pane_id: a.pane_id };
      else if (a.type === 'record_session') out.sessions.push({ agent_id: a.id, session_id: a.session_id });
      else if (a.type === 'rename') {
        const name = rename(a.pane_id, a.name, a.id);
        result(a.id, 'renamed', { pane_id: a.pane_id, herdr_name: name, ...(name !== a.name && { wanted: a.name, reason: 'agent_name_taken' }) });
      } else if (a.type === 'relabel') {
        cli(['workspace', 'rename', a.workspace_id, a.label]);
        for (const w of workspaces) if (w.workspace_id === a.workspace_id) w.label = a.label;
        result(a.id, 'relabeled', { workspace_id: a.workspace_id, label: a.label });
      } else if (a.type === 'launch') await launch(a);
    } catch (e) {
      if (a.type === 'launch') fail(a, null, e.message);
      else log(`${a.type} ${a.id} failed: ${e.message}`); // herdr refused a rename/relabel; the next pass retries
    }
  }
  return out;

  // spec §6.5: workspace → free shell pane (or split) → pane run → wait for detection → rename → bind → session.
  async function launch(a) {
    const { workspace_id, pane_id } = placeFor(a);
    used.add(pane_id);
    const known = sessionOf.get(a.id) ?? null;
    const tail = a.resume_args ?? [];
    // resumed: a recorded session. continued: no session recorded, so the newest one in the folder, if
    // any; rostr cannot tell a continue from a fresh start, so it reports `launched` with `continued`.
    let resumed = tail.length > 0 && known != null;
    let continued = tail.length > 0 && known == null;
    let agent = await run(pane_id, a.argv, a);
    // A resume of a session the agent never saved (e.g. never prompted) exits at once (`claude --resume`
    // prints "No conversation found"), and so may a continue with nothing to continue: start fresh in the
    // same pane instead of failing forever.
    let resumeFailed = null;
    if (agent === EXITED && tail.length > 0) {
      resumeFailed = known ?? tail.join(' ');
      log(`${tail.join(' ')} for ${a.id} exited; starting fresh`);
      resumed = continued = false;
      agent = await run(pane_id, a.argv.slice(0, -tail.length), a);
    }
    if (agent === EXITED) return fail(a, pane_id, `${a.kind} exited before herdr detected it`);
    if (!agent) return fail(a, pane_id, `no ${a.kind} agent detected within ${Math.round(waitMs / 1000)} s`);
    let herdr_name = null; // a refused rename must not undo a running agent; the next pass renames again
    try { herdr_name = rename(pane_id, a.name, a.id); } catch (e) { log(`rename ${a.id} failed: ${e.message}`); }
    out.bindings[a.id] = { pane_id };
    delete out.backoff[a.id];
    const session = sessionFor(agent.agent_session, agent.agent);
    if (session && session !== known) out.sessions.push({ agent_id: a.id, session_id: session });
    // detail never carries argv or env: profiles never leave the computer
    result(a.id, resumed ? 'resumed' : 'launched', {
      pane_id, workspace_id, herdr_name,
      ...(resumed && { session_changed: session != null && session !== known }),
      ...(continued && { continued: true }),
      ...(resumeFailed !== null && { resume_failed: resumeFailed }),
    });
  }

  async function run(paneId, argv, a) {
    cli(['pane', 'run', paneId, shellLine(argv, a.env)]);
    return waitForAgent(paneId, KINDS[a.kind].herdrKind);
  }

  function placeFor(a) {
    const ws = workspaces.find((w) => w.label === a.workspace_label);
    if (!ws) {
      const r = cli(['workspace', 'create', '--cwd', a.cwd, '--label', a.workspace_label, '--no-focus']);
      const created = { workspace_id: r.workspace.workspace_id, pane_id: r.root_pane.pane_id };
      workspaces.push({ workspace_id: created.workspace_id, label: a.workspace_label });
      panes.push({ pane_id: created.pane_id, workspace_id: created.workspace_id, cwd: a.cwd, kind: null });
      return created; // a new workspace's root pane is a fresh shell in cwd
    }
    const inWs = panes.filter((p) => p.workspace_id === ws.workspace_id);
    for (const p of inWs) {
      if (p.kind || p.cwd !== a.cwd || used.has(p.pane_id)) continue;
      if (isFreeShell(cli(['pane', 'process-info', '--pane', p.pane_id]).process_info)) return { workspace_id: ws.workspace_id, pane_id: p.pane_id };
    }
    if (!inWs.length) throw new Error(`workspace ${ws.workspace_id} has no panes`);
    const r = cli(['pane', 'split', inWs[0].pane_id, '--direction', 'right', '--cwd', a.cwd, '--no-focus']);
    panes.push({ pane_id: r.pane.pane_id, workspace_id: ws.workspace_id, cwd: a.cwd, kind: null });
    return { workspace_id: ws.workspace_id, pane_id: r.pane.pane_id };
  }

  // ponytail: polls `agent list` every pollMs (3 s) instead of listening for pane.agent_detected; the loop already
  // holds the event socket and a second subscriber per launch buys nothing at this rate.
  // Returns the agent, EXITED when the pane's shell owns the foreground again, or null on timeout.
  async function waitForAgent(paneId, herdrKind) {
    for (let waited = 0; ; waited += pollMs) {
      const found = (cli(['agent', 'list']).agents || []).find((x) => x.pane_id === paneId && x.agent === herdrKind);
      if (found) return found;
      if (waited > 0 && isFreeShell(cli(['pane', 'process-info', '--pane', paneId]).process_info)) return EXITED;
      if (waited >= waitMs) return null;
      await sleep(pollMs);
    }
  }

  // herdr refuses a name another live agent holds (agent_name_taken); then use the id-suffixed form.
  function rename(paneId, name, id) {
    try {
      cli(['agent', 'rename', paneId, name]);
      return name;
    } catch (e) {
      const fallback = idSuffixed(name, id);
      if (e.code !== 'agent_name_taken' || fallback === name) throw e;
      cli(['agent', 'rename', paneId, fallback]);
      return fallback;
    }
  }

  function fail(a, pane_id, error) {
    const fails = (out.backoff[a.id]?.fails || 0) + 1;
    const until = clock() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (fails - 1));
    out.backoff[a.id] = { until, fails };
    delete out.bindings[a.id];
    result(a.id, 'launch_failed', { pane_id, error, retry_at: new Date(until).toISOString() });
  }
}

module.exports = { applyActions, shellLine, isFreeShell };
