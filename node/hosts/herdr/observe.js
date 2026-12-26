'use strict';
const { cleanTokens } = require('../../../shared/tokens');
const { cleanCwd, cleanSession } = require('../../../shared/clean');
const { processTree } = require('../../sleep-activity');

// herdr lists → the engine's observed instances (one per pane). Pure; the fixtures in observe.test.js are herdr
// 0.8.2 output. `name` exists only on `agent list`; `agent`/`agent_session` on both lists. A pane without `agent`
// is a plain shell: kind, name, status and session_id are null. A workspace herdr opened on a git linked worktree
// (`herdr worktree create|open`) carries `worktree: {repo_root, checkout_path, is_linked_worktree, …}`: its panes
// get the `owner` hints of the settings (a repo's main checkout is not a worker's).

// herdr's display-only metadata ({name: text}, merged across the plugins that reported it) of a workspace or a
// pane. herdr does not say which plugin wrote a token, so `source` is where it was read.
const WORKSPACE_SOURCE = 'herdr-workspace';
const PANE_SOURCE = 'herdr-pane';
const tokensOf = (obj, source) => cleanTokens(obj && typeof obj === 'object' && !Array.isArray(obj)
  ? Object.entries(obj).map(([name, text]) => ({ source, name, text }))
  : []);
const workspaceTokens = (obj) => tokensOf(obj, WORKSPACE_SOURCE);
const paneTokens = (obj) => tokensOf(obj, PANE_SOURCE);

// herdr keeps a pane's last session ref after another agent replaces the one that reported it (a claude
// ref on a pane now running omp); resuming that id with the new agent fails, so it is not a session. Nor is
// one that could not be passed back to the agent as one argument (shared/clean.js).
const sessionFor = (ref, kind) => (kind && (!ref?.agent || ref.agent === kind) ? cleanSession(ref?.value) : null);

// Whose worker an agent in a linked worktree is, as hints the engine resolves (node/register.js ownerOf): the
// agent named by group 1 of settings.label on the workspace label, else with settings.repo the agent whose folder
// is the repo's main checkout.
function ownerHints(ws, { label = null, repo = false } = {}) {
  if (!ws?.checkout_path) return null;
  const name = label && typeof ws.label === 'string' ? label.exec(ws.label)?.[1] : null;
  const cwd = repo ? cleanCwd(ws.repo_root) : null;
  return name || cwd ? { ...(name && { name }), ...(cwd && { cwd }) } : null;
}

// workspaces: observe()'s {workspace_id, label, checkout_path, repo_root, tokens}; each pane gets its workspace's
// tokens and its own (`tokens` on pane/agent list), shared/tokens.js rules.
function toObserved(panes, agents, workspaces, settings) {
  const ws = new Map(workspaces.map((w) => [w.workspace_id, w]));
  const agentIn = new Map(agents.map((a) => [a.pane_id, a]));
  return panes.map((p) => {
    const a = agentIn.get(p.pane_id);
    const w = ws.get(p.workspace_id);
    const kind = a?.agent ?? p.agent ?? null;
    const owner = ownerHints(w, settings);
    return {
      id: p.pane_id,
      uid: p.terminal_id ?? null,
      workspace_id: p.workspace_id,
      workspace_label: w?.label ?? null,
      tokens: cleanTokens([...(w?.tokens ?? []), ...paneTokens(p.tokens ?? a?.tokens)]),
      focused: p.focused ?? a?.focused ?? null,
      cwd: cleanCwd(p.cwd ?? a?.cwd),
      kind,
      name: a?.name ?? null,
      status: kind ? (a?.agent_status ?? p.agent_status ?? 'unknown') : null,
      session_id: sessionFor(a?.agent_session ?? p.agent_session, kind),
      ...(owner && { owner }),
    };
  });
}

// A reply without its list (a notice before the JSON, an empty reply, a field renamed by a herdr upgrade) is no
// answer: it throws, the pass fails and nothing is decided. Read as "no panes" it would look like every pane
// closed by hand, which retires agents, and like every agent gone, which launches them all again.
async function list(cli, what, key) {
  const items = (await cli([what, 'list']))?.[key];
  if (!Array.isArray(items)) throw new Error(`herdr ${what} list: unexpected reply`);
  return items;
}

const SHELL_NAMES = new Set([
  'sh', 'bash', 'dash', 'zsh', 'fish', 'ksh', 'mksh', 'csh', 'tcsh',
  'elvish', 'xonsh', 'nu', 'pwsh', 'powershell', 'cmd',
]);

const normalizedProcessName = (name) => String(name || '')
  .split(/[/\\]/).pop()
  .replace(/^-/, '')
  .replace(/\.exe$/i, '')
  .toLowerCase();

// herdr's own "available shell" rule (src/platform/mod.rs available_pane_shell_from_job):
// the shell leads the foreground job alone, and the foreground process is a recognized shell
// (not an empty list and not an `exec`ed agent that kept the shell's PID).
function isFreeShell(info) {
  if (!Number.isInteger(info?.shell_pid) || info.shell_pid <= 0) return false;
  if (info.foreground_process_group_id !== info.shell_pid) return false;
  const procs = info.foreground_processes;
  if (!Array.isArray(procs) || procs.length === 0) return false;
  if (!procs.every((p) => p?.pid === info.shell_pid)) return false;
  const shell = procs.find((p) => p.pid === info.shell_pid);
  return SHELL_NAMES.has(normalizedProcessName(shell?.name));
}

const PROBES = 8; // panes asked at once

// cli: cli.js's cli or read.
// → { instances, workspaces, titles }: the last two are this adapter's own (where a launch may go; the terminal
// titles a sleep screen is found by).
// probe: check pane process-info for agent-reported panes to clear stale hook authority when the pane has fallen
// back to a bare shell with no running or suspended child processes. Pass probe: false when only layout/cwd/uid is needed.
async function observe(cli, settings, { probe = true, tree = processTree } = {}) {
  const workspaces = (await list(cli, 'workspace', 'workspaces')).map((w) => {
    const linked = w.worktree?.is_linked_worktree === true;
    return {
      workspace_id: w.workspace_id, label: w.label ?? null,
      checkout_path: linked ? w.worktree.checkout_path ?? null : null,
      repo_root: linked ? w.worktree.repo_root ?? null : null,
      tokens: workspaceTokens(w.tokens),
    };
  });
  const panes = await list(cli, 'pane', 'panes');
  const agents = await list(cli, 'agent', 'agents');
  const titles = new Map(panes.filter((p) => typeof p.terminal_title === 'string').map((p) => [p.pane_id, p.terminal_title]));
  const instances = toObserved(panes, agents, workspaces, settings);
  if (probe) {
    // herdr can retain stale agent hook authority after an agent or sleep screen exits back to a bare shell.
    // Clear those fields only when a recognized shell alone owns the foreground AND has no live/suspended children.
    const left = instances.filter((inst) => inst.kind);
    const free = [];
    const ask = async () => {
      for (let inst; (inst = left.shift());) {
        let info;
        try { info = (await cli(['pane', 'process-info', '--pane', inst.id], { timeout: 2_000 }))?.process_info; } catch { continue; }
        if (isFreeShell(info)) free.push([inst, info.shell_pid]);
      }
    };
    await Promise.all(Array.from({ length: PROBES }, ask));
    let snapshotTree = null;
    if (free.length) try { snapshotTree = tree(); } catch { /* no proof that a shell is alone: keep its agent */ }
    for (const [inst, shell] of free) {
      if (!snapshotTree?.pids.has(shell) || (snapshotTree.children.get(shell)?.length ?? 0) > 0) continue;
      inst.kind = null;
      inst.name = null;
      inst.status = null;
      inst.session_id = null;
    }
  }
  return { instances, workspaces, titles };
}

module.exports = { observe, toObserved, sessionFor, ownerHints, workspaceTokens, paneTokens, isFreeShell };
