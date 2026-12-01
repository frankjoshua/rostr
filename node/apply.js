'use strict';
const { setImmediate: yieldToIO } = require('node:timers/promises');
const { KINDS } = require('../shared/kinds');
const { idSuffixed } = require('../shared/names');
const { sessionFor, observe } = require('./observe');
const { isExpired, canSleep } = require('../shared/reconcile');
const { sleepDelay } = require('../shared/sleep');
const { SCREEN, infoFor, ompProcess, screenProcess } = require('./sleep-state');
const { processTree, hasLiveJobs, sessionMtime } = require('./sleep-activity');

const DETECT_WAIT_MS = 90_000, DETECT_POLL_MS = 3_000;    // spec §6.5: wait ≤ 90 s for detection
const BACKOFF_BASE_MS = 30_000, BACKOFF_MAX_MS = 600_000; // spec §6.5: exponential, max 10 min
const TERM_GRACE_MS = 10_000, STOP_POLL_MS = 250;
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
// backoff: {[agentId]: {until, fails, held?, pane_id?}}; pane_id is where a launch herdr never detected left its
// program running.
// Returns bindings, backoff, sessions, results and sleep-abort wake requests.
async function applyActions(actions, ctx) {
  const {
    cli, clock = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
    waitMs = DETECT_WAIT_MS, pollMs = DETECT_POLL_MS, holdMs = HOLD_MS,
  } = ctx;
  const signal = ctx.signal ?? process.kill;
  const out = { bindings: { ...ctx.bindings }, backoff: { ...ctx.backoff }, sessions: [], results: [], wakeRequests: [] };
  const sessionOf = new Map((ctx.desired || []).map((d) => [d.id, d.session_id ?? null]));
  const desiredById = new Map((ctx.desired || []).map((d) => [d.id, d]));
  const current = (id) => ctx.getAgent ? ctx.getAgent(id) : desiredById.get(id);
  const panes = ctx.observed.map((p) => ({ pane_id: p.pane_id, workspace_id: p.workspace_id, cwd: p.cwd, kind: p.kind }));
  const workspaces = ctx.workspaces.map((w) => ({ ...w }));
  const used = new Set(); // panes launched into during this call
  const result = (agent_id, type, detail) => out.results.push({ agent_id, type, detail });

  for (const a of actions) {
    // Synchronous herdr commands must not starve event subscriptions or the server link.
    await yieldToIO();
    try {
      const agent = current(a.id);
      if (a.type !== 'expire' && (ctx.getAgent && !agent || agent && isExpired(agent, clock()))) continue;
      if (a.type === 'unbind') delete out.bindings[a.id];
      else if (a.type === 'hold') {
        const b = out.backoff[a.id];
        out.backoff[a.id] = { ...b, until: Math.max(b?.until || 0, clock() + holdMs), fails: b?.fails || 0, held: true };
      } else if (a.type === 'release') delete out.backoff[a.id];
      else if (a.type === 'bind') {
        const terminal = ctx.observed.find((p) => p.pane_id === a.pane_id)?.terminal_id;
        out.bindings[a.id] = { pane_id: a.pane_id, ...(terminal && { terminal_id: terminal }) };
      }
      else if (a.type === 'record_session') out.sessions.push({ agent_id: a.id, session_id: a.session_id });
      else if (a.type === 'rename') {
        const name = rename(a.pane_id, a.name, a.id);
        result(a.id, 'renamed', { pane_id: a.pane_id, herdr_name: name, ...(name !== a.name && { wanted: a.name, reason: 'agent_name_taken' }) });
      } else if (a.type === 'relabel') {
        cli(['workspace', 'rename', a.workspace_id, a.label]);
        for (const w of workspaces) if (w.workspace_id === a.workspace_id) w.label = a.label;
        result(a.id, 'relabeled', { workspace_id: a.workspace_id, label: a.label });
      } else if (a.type === 'launch') await launch(a);
      else if (a.type === 'sleep_screen') await sleepScreen(a, agent);
      else if (a.type === 'wake_screen') await wakeScreen(a);
      else if (a.type === 'expire') expire(a);
    } catch (e) {
      if (a.type === 'launch') fail(a, null, e.message);
      else if (a.type === 'expire') {
        log(`expire ${a.id} failed: ${e.message}`);
        result(a.id, 'expire_failed', { expires_at: a.expires_at, pane_id: a.pane_id, error: e.message });
      } else log(`${a.type} ${a.id} failed: ${e.message}`); // herdr refused a rename/relabel; the next pass retries
    }
  }
  return out;

  function expire(a) {
    const agent = current(a.id);
    if (ctx.getAgent && !agent || agent && (agent.expires_at !== a.expires_at || !isExpired(agent, clock()))) return;
    if (a.error) throw new Error(a.error);
    if (a.pane_id !== null) {
      const fresh = observe(cli).observed;
      const pane = fresh.find((p) => p.pane_id === a.pane_id);
      if (pane) {
        const identity = a.identity;
        const sameTerminal = identity.terminal_id && identity.terminal_id === pane.terminal_id;
        const sameSession = identity.session_id && identity.session_id === pane.session_id;
        if (pane.cwd !== identity.cwd || (identity.terminal_id && !sameTerminal)
          || (pane.kind ? pane.kind !== identity.kind || pane.agent_name !== identity.agent_name
            || (identity.session_id ? !sameSession : !sameTerminal) : !sameTerminal)) {
          throw new Error(`pane ${a.pane_id} no longer has the expired agent's identity`);
        }
        if (identity.session_id && fresh.filter((p) => p.kind === identity.kind && p.session_id === identity.session_id).length > 1) {
          throw new Error(`native session is now present in multiple panes`);
        }
        if (Object.entries(out.bindings).some(([id, b]) => id !== a.id && b.pane_id === a.pane_id)) {
          throw new Error(`pane ${a.pane_id} is bound to another agent`);
        }
        if (!pane.kind) {
          const info = infoFor(cli, a.pane_id);
          if (!isFreeShell(info) && !screenProcess(info, ctx.desiredPath, a.id)) {
            throw new Error(`pane ${a.pane_id} has unrelated foreground work`);
          }
        }
        // Persist the reason before closing: a crash or an offline report must never turn this into a
        // hand-close retirement, which would bypass the server's exact expiry validation.
        out.backoff[a.id] = { ...out.backoff[a.id], expiring: { expires_at: a.expires_at, pane_id: a.pane_id } };
        ctx.beforeExpire?.(out.backoff);
        cli(['pane', 'close', a.pane_id]);
      }
    }
    delete out.bindings[a.id];
    result(a.id, 'expired', { expires_at: a.expires_at, pane_id: a.pane_id });
  }

  // Re-read the foreground job before every signal, including escalation. Never signal the shell,
  // a successor job, or a screen that already exec'd the agent.
  async function stopForeground(pane, identify, pid, stillWanted, beforeSignal = () => true) {
    let deadline;
    for (let sig = 'SIGTERM'; ;) {
      const info = infoFor(cli, pane);
      if (isFreeShell(info)) return true;
      if (identify(info)?.pid !== pid || !stillWanted()) return false;
      if (sig) {
        if (!beforeSignal(sig)) return false;
        try { signal(pid, sig); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        if (sig === 'SIGKILL') {
          await sleep(STOP_POLL_MS);
          return isFreeShell(infoFor(cli, pane));
        }
        deadline = clock() + TERM_GRACE_MS;
      }
      await sleep(STOP_POLL_MS);
      sig = clock() >= deadline ? 'SIGKILL' : null;
    }
  }

  function sleepCurrent(a, agent) {
    return agent?.enabled && agent.asleep_at === a.asleep_at && agent.cwd === a.cwd;
  }

  async function sleepScreen(a, agent) {
    if (!agent || agent.asleep_at !== a.asleep_at || agent.cwd !== a.cwd) return;
    if (ctx.canRunScreen === false) throw new Error('sleep screens require Node.js with process.execve');
    let paneId = a.pane_id;
    const abort = (reason) => {
      const wake = ctx.recordWake(a.id, a.asleep_at, reason);
      out.wakeRequests.push({ agent_id: a.id, asleep_at: wake.asleep_at, reason: wake.reason });
    };
    if (paneId) {
      const fresh = observe(cli).observed;
      const pane = fresh.find((p) => p.pane_id === paneId);
      if (!pane || pane.terminal_id !== a.terminal_id || pane.cwd !== a.cwd) return;
      const info = infoFor(cli, paneId);
      if (!isFreeShell(info)) {
        if (screenProcess(info, ctx.desiredPath, a.id)) return;
        if (pane.kind !== 'omp') throw new Error(`pane ${paneId} has unrelated foreground work`);
        const policy = ctx.sleepAfter();
        const duration = sleepDelay(policy, agent.sleep_after);
        if (!agent.enabled || !agent.resume || !agent.session_id || agent.channels?.some((c) => c.type === 'buzz')
          || !duration || agent.sleep_reason !== `idle ${duration}`) return abort('policy_changed');
        const verified = { pane_id: paneId, terminal_id: agent.sleep_terminal_id };
        pane.session_mtime = sessionMtime(pane.session_id, clock());
        if (!canSleep({ ...agent, name: a.name, asleep_at: null }, pane, verified, policy, clock())
          || (agent.session_id && fresh.filter((p) => p.kind === 'omp' && p.session_id === agent.session_id).length > 1)) {
          return abort('activity');
        }
        const omp = ompProcess(info);
        if (!omp) return abort('activity');
        if (!ctx.channelsDetached(a.id, pane)) return abort('policy_changed');
        ctx.persistDesired();
        let activity = false, signalled = false;
        const stopped = await stopForeground(paneId, ompProcess, omp.pid, () => {
          const next = current(a.id);
          return sleepCurrent(a, next) && !isExpired(next, clock());
        }, (sig) => {
          const tree = (ctx.processTree ?? processTree)();
          activity = hasLiveJobs(tree, omp.pid);
          if (!activity && sig === 'SIGTERM') {
            pane.session_mtime = sessionMtime(pane.session_id, clock());
            activity = !canSleep({ ...agent, name: a.name, asleep_at: null }, pane, verified, policy, clock());
          }
          if (!activity) signalled = true;
          return !activity;
        });
        const next = current(a.id);
        if (!stopped && (activity || !signalled && sleepCurrent(a, next) && !isExpired(next, clock()))) return abort('activity');
        if (!stopped) return;
      }
    } else {
      ({ pane_id: paneId } = placeFor(a));
    }
    const next = current(a.id);
    if (!next?.enabled || next.cwd !== a.cwd || isExpired(next, clock())) return;
    const terminal = observe(cli).observed.find((p) => p.pane_id === paneId);
    if (!terminal || terminal.cwd !== a.cwd || (a.terminal_id && terminal.terminal_id !== a.terminal_id)
      || !isFreeShell(infoFor(cli, paneId))) return;
    if (!next.asleep_at) {
      await launch(a, { pane_id: paneId, workspace_id: terminal.workspace_id });
      return;
    }
    if (!sleepCurrent(a, next)) return;
    ctx.persistDesired();
    cli(['pane', 'run', paneId, shellLine([process.execPath, SCREEN, ctx.desiredPath, a.id, a.asleep_at, ctx.configPath, ctx.herdrSession])]);
    used.add(paneId);
    out.bindings[a.id] = { pane_id: paneId, terminal_id: terminal.terminal_id };
    delete out.backoff[a.id];
  }

  async function wakeScreen(a) {
    const pane = observe(cli).observed.find((p) => p.pane_id === a.pane_id);
    if (!pane || pane.cwd !== a.cwd || pane.terminal_id !== a.terminal_id) return;
    const identify = (info) => screenProcess(info, ctx.desiredPath, a.id);
    const screen = identify(infoFor(cli, a.pane_id));
    if (!screen || current(a.id)?.asleep_at
      || !await stopForeground(a.pane_id, identify, screen.pid, () => current(a.id) && !current(a.id).asleep_at)) return;
    const agent = current(a.id);
    if (agent?.enabled && !agent.asleep_at && agent.cwd === a.cwd && isFreeShell(infoFor(cli, a.pane_id))) {
      await launch(a, { pane_id: a.pane_id, workspace_id: pane.workspace_id });
    }
  }

  // spec §6.5: workspace → free shell pane (or split) → pane run → wait for detection → rename → bind → session.
  async function launch(a, placement) {
    if (isExpired(current(a.id) || a, clock())) return;
    // A launch herdr never detected (a wrapper it does not know, a kind that is not the profile's program) left
    // its program running: starting it again on every retry would pile up copies.
    const left = out.backoff[a.id]?.pane_id;
    if (left && stillBusy(a.id, left)) return fail(a, left, `the program started in ${left} is still running, undetected by herdr`, true);
    const { workspace_id, pane_id } = placement || placeFor(a);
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
    if (!agent) return fail(a, pane_id, `no ${a.kind} agent detected within ${Math.round(waitMs / 1000)} s`, true);
    let herdr_name = null; // a refused rename must not undo a running agent; the next pass renames again
    try { if (!isExpired(current(a.id) || a, clock())) herdr_name = rename(pane_id, a.name, a.id); } catch (e) { log(`rename ${a.id} failed: ${e.message}`); }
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
    if (isExpired(current(a.id) || a, clock())) return EXITED;
    cli(['pane', 'run', paneId, shellLine(argv, a.env)]);
    return waitForAgent(paneId, KINDS[a.kind].herdrKind);
  }

  // Closed since → not busy. A pane herdr cannot answer for is taken as busy: the next retry looks again.
  function stillBusy(agentId, paneId) {
    if (Object.entries(out.bindings).some(([id, b]) => id !== agentId && b.pane_id === paneId)) return false;
    if (!panes.some((p) => p.pane_id === paneId)) return false;
    try { return !isFreeShell(cli(['pane', 'process-info', '--pane', paneId]).process_info); } catch { return true; }
  }

  // A free shell pane of the workspace in the agent's folder, else a new pane. Never a pane bound to another
  // agent (one that quit there and is held): that agent would claim the pane, and with it this agent's session.
  function placeFor(a) {
    const ws = workspaces.find((w) => w.label === a.workspace_label);
    if (!ws) {
      const r = cli(['workspace', 'create', '--cwd', a.cwd, '--label', a.workspace_label, '--no-focus']);
      const created = { workspace_id: r.workspace.workspace_id, pane_id: r.root_pane.pane_id };
      workspaces.push({ workspace_id: created.workspace_id, label: a.workspace_label });
      panes.push({ pane_id: created.pane_id, workspace_id: created.workspace_id, cwd: a.cwd, kind: null });
      return created; // a new workspace's root pane is a fresh shell in cwd
    }
    const taken = new Set(Object.entries(out.bindings).filter(([id]) => id !== a.id).map(([, b]) => b.pane_id));
    const inWs = panes.filter((p) => p.workspace_id === ws.workspace_id);
    for (const p of inWs) {
      if (p.kind || p.cwd !== a.cwd || used.has(p.pane_id) || taken.has(p.pane_id)) continue;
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

  // running: the program was started in pane_id and may still run there.
  function fail(a, pane_id, error, running = false) {
    const fails = (out.backoff[a.id]?.fails || 0) + 1;
    const until = clock() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (fails - 1));
    out.backoff[a.id] = { until, fails, ...(running && { pane_id }) };
    delete out.bindings[a.id];
    result(a.id, 'launch_failed', { pane_id, error, retry_at: new Date(until).toISOString() });
  }
}

module.exports = { applyActions, shellLine, isFreeShell };
