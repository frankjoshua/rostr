'use strict';
// Sleep on herdr (the `sleep` trait): an idle omp agent gives up its process and rostr's sleep screen
// (node/sleep-screen.js) runs in its pane until someone types there or the agent is woken. The decisions are the
// engine's and the server's; here is how a pane is looked at, how omp is stopped and how the screen is started
// and ended, each step re-reading what the pane runs now.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { canSleep } = require('../../../shared/reconcile');
const { sleepDelay } = require('../../../shared/sleep');
const { SCREEN, SCREEN_TITLE } = require('../../sleep-state');
const { processTree, hasLiveJobs, sessionMtime } = require('../../sleep-activity');
const { observe } = require('./observe');
const { shellLine, isFreeShell, placing } = require('./actions');

const TERM_GRACE_MS = 10_000, PROMPT_SETTLE_MS = 3_000, STOP_POLL_MS = 250;

const infoFor = (cli, pane) => cli(['pane', 'process-info', '--pane', pane], { timeout: 2_000 }).process_info;

// The one process of a pane's foreground job that `identifies` picks, never the shell: the only thing signalled.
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

// cli: cli.js's; settings: the [host] table; desiredPath, configPath: what a screen is started with (it reads the
// agent from desired.json and the launch profile from the node's config when it wakes); launch, place: actions.js's.
function herdrSleep({ cli, settings, desiredPath, configPath, launch, place, signal = process.kill, tree = processTree,
  ps = execFileSync, canRunScreen = typeof process.execve === 'function', folderExists = fs.existsSync }) {
  // Which panes show a sleep screen: a screen sets its terminal title to rostr-sleep:<its pid>, and one process
  // snapshot says which of those pids are a screen of this node in the terminal's foreground, and for which agent
  // and sleep. → {[pane id]: {agent_id, asleep_at} | 'unverified'} (the snapshot could not be taken: nothing is
  // done with those panes this pass). No pane is probed.
  function screens(snapshot) {
    const titled = new Map(); // pid → pane id, null when two panes claim it
    for (const [id, title] of snapshot.titles) {
      if (!title.startsWith(SCREEN_TITLE)) continue;
      const pid = title.slice(SCREEN_TITLE.length);
      if (!/^[1-9]\d{0,9}$/.test(pid) || Number(pid) <= 1 || Number(pid) > 0x7fffffff) continue;
      titled.set(pid, titled.has(pid) ? null : id);
    }
    const marks = {};
    if (!titled.size) return marks;
    let processes;
    try {
      processes = ps('ps', ['-ww', '-p', [...titled.keys()].join(','), '-o', 'pid=', '-o', 'stat=', '-o', 'command='], {
        encoding: 'utf8', timeout: 2_000,
      });
    } catch (e) {
      // ps exits 1 with no output when every marked process has already gone away.
      if (!(e.status === 1 && !e.stderr?.trim() && !e.stdout?.trim())) {
        for (const [id, title] of snapshot.titles) {
          if (title.startsWith(SCREEN_TITLE) && titled.has(title.slice(SCREEN_TITLE.length))) marks[id] = 'unverified';
        }
      }
      return marks; // A terminal title can outlive the process that set it.
    }
    const prefix = `${process.execPath} ${SCREEN} ${desiredPath} `;
    for (const line of processes.split('\n')) {
      const row = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      const id = row && titled.get(row[1]);
      if (!id || !row[2].includes('+') || /^[TXZ]/.test(row[2]) || !row[3].startsWith(prefix)) continue;
      const [agent_id, asleep_at] = row[3].slice(prefix.length).split(' ', 2);
      if (Number.isFinite(Date.parse(asleep_at))) marks[id] = { agent_id, asleep_at };
    }
    return marks;
  }

  // The panes among `ids` whose foreground job is one verified omp with no job of its own running (a background
  // command, a subagent): the others must not be put to sleep.
  function quiet(ids) {
    const jobs = tree();
    if (!jobs) return [];
    return ids.filter((id) => {
      let omp;
      try { omp = ompProcess(infoFor(cli, id)); } catch { /* no verified foreground job */ }
      return omp && !hasLiveJobs(jobs, omp.pid);
    });
  }

  // Wait briefly for a shell prompt hook (e.g. starship) to finish after a signalled job exits, without ever
  // signalling whatever replaced it. If an omp process took over (e.g. a screen that exec'd omp), stop immediately.
  async function waitForFreeShell(pane, pass, stillWanted, limitMs = PROMPT_SETTLE_MS) {
    const until = pass.clock() + limitMs;
    for (;;) {
      const info = infoFor(cli, pane);
      if (isFreeShell(info)) return true;
      if (ompProcess(info) || !stillWanted() || pass.clock() >= until) return false;
      await pass.sleep(STOP_POLL_MS);
    }
  }

  // Re-read the foreground job before every signal, including escalation. Never signal the shell,
  // a successor job, or a screen that already exec'd the agent.
  async function stopForeground(pane, identify, pid, pass, stillWanted, beforeSignal = () => true) {
    let deadline, sent = false;
    for (let sig = 'SIGTERM'; ;) {
      const info = infoFor(cli, pane);
      if (isFreeShell(info)) return true;
      if (!stillWanted()) return false;
      if (identify(info)?.pid !== pid) {
        return sent ? waitForFreeShell(pane, pass, stillWanted) : false;
      }
      if (sig) {
        if (!beforeSignal(sig)) return false;
        sent = true;
        try { signal(pid, sig); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        if (sig === 'SIGKILL') {
          await pass.sleep(STOP_POLL_MS);
          return waitForFreeShell(pane, pass, stillWanted);
        }
        deadline = pass.clock() + TERM_GRACE_MS;
      }
      await pass.sleep(STOP_POLL_MS);
      sig = pass.clock() >= deadline ? 'SIGKILL' : null;
    }
  }

  const sleepCurrent = (a, agent) => agent?.enabled && agent.asleep_at === a.asleep_at && agent.cwd === a.cwd;

  // → { instance_id, uid }: the screen runs in that pane now. { launched }: the agent woke meanwhile and was
  // started again there. { aborted: reason }: it must not sleep after all. undefined: nothing to do.
  async function sleep(a, agent, pass) {
    if (!canRunScreen) throw new Error('sleep screens require Node.js with process.execve');
    let paneId = a.instance_id;
    if (paneId) {
      const fresh = (await observe(cli, settings, { probe: false })).instances;
      const pane = fresh.find((p) => p.id === paneId);
      if (!pane || pane.uid !== a.uid || pane.cwd !== a.cwd) return undefined;
      const info = infoFor(cli, paneId);
      if (!isFreeShell(info)) {
        if (screenProcess(info, desiredPath, a.id)) return undefined;
        if (pane.kind !== 'omp') throw new Error(`pane ${paneId} has unrelated foreground work`);
        const policy = pass.sleepAfter();
        const duration = sleepDelay(policy, agent.sleep_after);
        if (!agent.enabled || !agent.resume || !agent.session_id || agent.channels?.some((c) => c.type === 'buzz')
          || !duration || agent.sleep_reason !== `idle ${duration}`) return { aborted: 'policy_changed' };
        const verified = { instance_id: paneId, uid: agent.sleep_uid };
        pane.session_mtime = sessionMtime(pane.session_id, pass.clock());
        if (!canSleep({ ...agent, name: a.name, asleep_at: null }, pane, verified, policy, pass.clock())
          || (agent.session_id && fresh.filter((p) => p.kind === 'omp' && p.session_id === agent.session_id).length > 1)) {
          return { aborted: 'activity' };
        }
        const omp = ompProcess(info);
        if (!omp) return { aborted: 'activity' };
        if (!pass.channelsDetached(a.id, pane)) return { aborted: 'policy_changed' };
        pass.persistDesired();
        let activity = false, signalled = false;
        const stopped = await stopForeground(paneId, ompProcess, omp.pid, pass, () => {
          const next = pass.agent(a.id);
          return sleepCurrent(a, next) && !pass.expired(next);
        }, (sig) => {
          activity = hasLiveJobs(tree(), omp.pid);
          if (!activity && sig === 'SIGTERM') {
            pane.session_mtime = sessionMtime(pane.session_id, pass.clock());
            activity = !canSleep({ ...agent, name: a.name, asleep_at: null }, pane, verified, policy, pass.clock());
          }
          if (!activity) signalled = true;
          return !activity;
        });
        const next = pass.agent(a.id);
        if (!stopped && (activity || !signalled && sleepCurrent(a, next) && !pass.expired(next))) return { aborted: 'activity' };
        if (!stopped) return undefined;
      }
    } else {
      if (!folderExists(a.cwd)) return undefined; // it stays asleep without a screen; waking it reports the folder
      ({ pane_id: paneId } = place(a, pass));
    }
    const next = pass.agent(a.id);
    if (!next?.enabled || next.cwd !== a.cwd || pass.expired(next)) return undefined;
    const terminal = (await observe(cli, settings, { probe: false })).instances.find((p) => p.id === paneId);
    if (!terminal || terminal.cwd !== a.cwd || (a.uid && terminal.uid !== a.uid)
      || !isFreeShell(infoFor(cli, paneId))) return undefined;
    if (!next.asleep_at) return { launched: await launch(a, pass, { pane_id: paneId, workspace_id: terminal.workspace_id }) };
    if (!sleepCurrent(a, next)) return undefined;
    pass.persistDesired();
    cli(['pane', 'run', paneId, shellLine([process.execPath, SCREEN, desiredPath, a.id, a.asleep_at, configPath])]);
    placing(pass).used.add(paneId); // no launch of this pass may take the pane while the screen is starting in it
    return { instance_id: paneId, uid: terminal.uid };
  }

  // → { launched }: the screen was ended (or already exited to a free shell) and the agent started again in its pane.
  // undefined: nothing to do.
  async function wake(a, pass) {
    const pane = (await observe(cli, settings, { probe: false })).instances.find((p) => p.id === a.instance_id);
    if (!pane || pane.cwd !== a.cwd || pane.uid !== a.uid) return undefined;
    if (pass.agent(a.id)?.asleep_at) return undefined;
    const identify = (info) => screenProcess(info, desiredPath, a.id);
    const info = infoFor(cli, a.instance_id);
    if (!isFreeShell(info)) {
      const screen = identify(info);
      if (!screen
        || !await stopForeground(a.instance_id, identify, screen.pid, pass, () => pass.agent(a.id) && !pass.agent(a.id).asleep_at)) return undefined;
    }
    const agent = pass.agent(a.id);
    if (agent?.enabled && !agent.asleep_at && agent.cwd === a.cwd && isFreeShell(infoFor(cli, a.instance_id))) {
      return { launched: await launch(a, pass, { pane_id: a.instance_id, workspace_id: pane.workspace_id }) };
    }
    return undefined;
  }

  return { screens, quiet, sleep, wake, sleepReady: canRunScreen };
}

module.exports = { herdrSleep, ompProcess, screenProcess };
