'use strict';
const { cleanTokens, workspaceTokens, paneTokens } = require('../shared/tokens');
const { cleanCwd, cleanSession } = require('../shared/clean');

// herdr lists → reconcile's observed panes. Pure; the fixtures in observe.test.js are herdr 0.8.2 output.
// `name` exists only on `agent list`; `agent`/`agent_session` on both lists. A pane without `agent` is a
// plain shell: kind, agent_name, agent_status and session_id are null. A workspace herdr opened on a git
// linked worktree (`herdr worktree create|open`) carries `worktree: {repo_root, checkout_path, is_linked_worktree, …}`;
// its panes get that checkout_path and repo_root, every other pane null (a repo's main checkout is not a worker's).

// herdr keeps a pane's last session ref after another agent replaces the one that reported it (a claude
// ref on a pane now running omp); resuming that id with the new agent fails, so it is not a session. Nor is
// one that could not be passed back to the agent as one argument (shared/clean.js).
const sessionFor = (ref, kind) => (kind && (!ref?.agent || ref.agent === kind) ? cleanSession(ref?.value) : null);

// workspaces: observe()'s {workspace_id, label, checkout_path, repo_root, tokens}; each pane gets its workspace's
// tokens and its own (`tokens` on pane/agent list, herdr-pane), shared/tokens.js rules.
function toObserved(panes, agents, workspaces) {
  const ws = new Map(workspaces.map((w) => [w.workspace_id, w]));
  const agentIn = new Map(agents.map((a) => [a.pane_id, a]));
  return panes.map((p) => {
    const a = agentIn.get(p.pane_id);
    const kind = a?.agent ?? p.agent ?? null;
    return {
      pane_id: p.pane_id,
      workspace_id: p.workspace_id,
      workspace_label: ws.get(p.workspace_id)?.label ?? null,
      checkout_path: ws.get(p.workspace_id)?.checkout_path ?? null,
      repo_root: ws.get(p.workspace_id)?.repo_root ?? null,
      tokens: cleanTokens([...(ws.get(p.workspace_id)?.tokens ?? []), ...paneTokens(p.tokens ?? a?.tokens)]),
      tab_id: p.tab_id ?? null,
      terminal_id: p.terminal_id ?? null,
      focused: p.focused ?? a?.focused ?? null,
      ...(typeof p.terminal_title === 'string' && { terminal_title: p.terminal_title }),
      cwd: cleanCwd(p.cwd ?? a?.cwd),
      kind,
      agent_name: a?.name ?? null,
      agent_status: kind ? (a?.agent_status ?? p.agent_status ?? 'unknown') : null,
      session_id: sessionFor(a?.agent_session ?? p.agent_session, kind),
    };
  });
}

// A reply without its list (a notice before the JSON, an empty reply, a field renamed by a herdr upgrade) is no
// answer: it throws, the pass fails and nothing is decided. Read as "no panes" it would look like every pane
// closed by hand, which retires agents, and like every agent gone, which launches them all again.
function list(cli, what, key) {
  const items = cli([what, 'list'])?.[key];
  if (!Array.isArray(items)) throw new Error(`herdr ${what} list: unexpected reply`);
  return items;
}

function observe(cli) {
  const workspaces = list(cli, 'workspace', 'workspaces').map((w) => {
    const linked = w.worktree?.is_linked_worktree === true;
    return {
      workspace_id: w.workspace_id, label: w.label ?? null,
      checkout_path: linked ? w.worktree.checkout_path ?? null : null,
      repo_root: linked ? w.worktree.repo_root ?? null : null,
      tokens: workspaceTokens(w.tokens),
    };
  });
  const panes = list(cli, 'pane', 'panes');
  const agents = list(cli, 'agent', 'agents');
  return { observed: toObserved(panes, agents, workspaces), workspaces };
}

module.exports = { observe, toObserved, sessionFor };
