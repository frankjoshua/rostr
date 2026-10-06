'use strict';

// herdr lists → reconcile's observed panes. Pure; the fixtures in observe.test.js are herdr 0.8.2 output.
// `name` exists only on `agent list`; `agent`/`agent_session` on both lists. A pane without `agent` is a
// plain shell: kind, agent_name, agent_status and session_id are null.

// herdr keeps a pane's last session ref after another agent replaces the one that reported it (a claude
// ref on a pane now running omp); resuming that id with the new agent fails, so it is not a session.
const sessionFor = (ref, kind) => (ref?.value && kind && (!ref.agent || ref.agent === kind) ? ref.value : null);

function toObserved(panes, agents, workspaces) {
  const label = new Map(workspaces.map((w) => [w.workspace_id, w.label ?? null]));
  const agentIn = new Map(agents.map((a) => [a.pane_id, a]));
  return panes.map((p) => {
    const a = agentIn.get(p.pane_id);
    const kind = a?.agent ?? p.agent ?? null;
    return {
      pane_id: p.pane_id,
      workspace_id: p.workspace_id,
      workspace_label: label.get(p.workspace_id) ?? null,
      tab_id: p.tab_id ?? null,
      terminal_id: p.terminal_id ?? null,
      cwd: p.cwd ?? a?.cwd ?? null,
      kind,
      agent_name: a?.name ?? null,
      agent_status: kind ? (a?.agent_status ?? p.agent_status ?? 'unknown') : null,
      session_id: sessionFor(a?.agent_session ?? p.agent_session, kind),
    };
  });
}

function observe(cli) {
  const workspaces = (cli(['workspace', 'list']).workspaces || []).map((w) => ({ workspace_id: w.workspace_id, label: w.label ?? null }));
  const panes = cli(['pane', 'list']).panes || [];
  const agents = cli(['agent', 'list']).agents || [];
  return { observed: toObserved(panes, agents, workspaces), workspaces };
}

module.exports = { observe, toObserved, sessionFor };
