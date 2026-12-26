'use strict';
// The herdr host (spec §4): a node serves one herdr session; an instance is a pane, its uid the pane's terminal,
// a workspace herdr's own. Only this directory (and herdr-plugin/) calls herdr.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('smol-toml');
const { assignHerdrNames } = require('./names');
const { makeHerdr, socketPathFor, checkSession } = require('./cli');
const { observe } = require('./observe');
const { herdrActions } = require('./actions');
const { herdrSleep, screenProcess } = require('./sleep');

const traits = {
  can: ['launch', 'rename', 'relabel', 'close', 'sleep'],
  describes: 'rostr',  // rostr names the pane's agent and expects its program and folder there
  durable: false,      // a pane is gone after a restart whatever happened to it: only an end this run watched counts
  sessions: 'native',  // herdr reports the agent programs' own session references
  reads: ['usage', 'model', 'effort'], // all from those sessions' files, for the kinds rostr has a reader for
  idlePassMs: 10_000,  // herdr announces no session-wide status change, so this bounds status lag
};

// Session-wide subscriptions (herdr 0.8.2 accepts them all). `workspace.metadata_updated` fires only when a
// workspace's tokens change, so they reach the server within the debounce. Not subscribed: `pane.updated` fires on
// every terminal title change (spinner titles would starve the debounce), and `pane.agent_status_changed` needs a
// pane_id (and fires on title changes too), so status changes and pane tokens reach the server on the idle pass.
// `worktree.removed` arrives as {event: "worktree_removed", data: {workspace_id, workspace?, worktree: {path, …}, forced}};
// `pane.exited` as {event: "pane_exited", data: {pane_id, workspace_id}} (the pane's process died; herdr removes the pane next).
const EVENTS = ['pane.agent_detected', 'pane.exited', 'pane.closed', 'workspace.closed', 'workspace.renamed', 'workspace.metadata_updated', 'worktree.removed'];

// The [host] table of node.toml: `session` (the herdr session this node serves, default "default"), and how a
// worktree's agent is told to be someone's worker: `label` (a pattern on the worktree's workspace label whose group
// 1 names the agent it reports to) and `repo` (a worktree of an agent's repo reports to the agent in its main checkout).
function settings(table) {
  const problems = [];
  for (const key of Object.keys(table)) if (!['session', 'label', 'repo'].includes(key)) problems.push(`unknown key "${key}"`);
  let session = 'default';
  if (table.session !== undefined) {
    try { session = checkSession(table.session); } catch (e) { problems.push(`session ${e.message}`); }
  }
  let label = null;
  if (table.label !== undefined) {
    try {
      label = new RegExp(table.label);
      if (typeof table.label !== 'string' || !table.label || new RegExp(`${table.label}|`).exec('').length < 2) {
        label = null;
        problems.push('label must have a capture group naming the agent a worktree reports to');
      }
    } catch (e) { problems.push(`label is not a valid regular expression: ${e.message}`); }
  }
  if (table.repo !== undefined && typeof table.repo !== 'boolean') problems.push('repo must be true or false');
  if (problems.length) throw new Error(problems.join('; '));
  return { session, label, repo: table.repo === true };
}

// Plugin hooks get HERDR_PLUGIN_STATE_DIR, the same for every herdr session. Outside a hook (`rostr-node run`, a
// terminal) the default is that directory, by herdr's rule ($XDG_STATE_HOME or ~/.local/state, then
// herdr/plugins/<plugin id>), so both see one loop.pid. The default session's node keeps its files there; the
// node of any other session in sessions/<session> below it.
function stateDir({ session }) {
  const plugin = process.env.HERDR_PLUGIN_STATE_DIR
    || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'herdr/plugins/rostr');
  return session === 'default' ? plugin : path.join(plugin, 'sessions', session);
}

// The host over a herdr CLI (cli.js's cli, and its read to observe with): everything a pass asks of it. open() adds
// the socket: the events and the versions. s: the [host] settings; socketPath: where that session's herdr listens;
// desiredPath, configPath: what a sleep screen is started with.
function hostOver({ cli, read }, { settings: s, socketPath, desiredPath, configPath }) {
  const acts = herdrActions({ cli, screenIn: (info, agentId) => !!screenProcess(info, desiredPath, agentId) });
  const sleeping = herdrSleep({ cli, settings: s, desiredPath, configPath, launch: acts.launch, place: acts.place });
  return {
    id: s.session,
    where: `herdr=${socketPath} session=${s.session}`,
    observe: () => observe(read, s),
    // The pane an agent lives in: one it is named in, or its sleep screen (a pane, not a named herdr agent). An
    // exited agent's pane is a plain shell and no way to reach it.
    channel: (inst) => (inst.name || inst.asleep
      ? { type: 'herdr-pane', config: { herdr_session: s.session, socket_path: socketPath, pane_id: inst.id, herdr_name: inst.name } } : null),
    linkValues: (inst) => ({ pane_id: inst.id, herdr_name: inst.name, session: s.session, workspace_id: inst.workspace_id }),
    launch: acts.launch, rename: acts.rename, relabel: acts.relabel, close: acts.close,
    ...sleeping,
  };
}

function open({ settings: s, cfg, log, on }) {
  const socketPath = path.resolve(socketPathFor(s.session));
  // What this node starts (a channel's bridge) finds herdr through the environment: this node's herdr, also when
  // the client was started from a terminal or from a pane of another session.
  process.env.HERDR_SOCKET_PATH = socketPath;
  const herdr = makeHerdr({ socketPath });
  herdr.subscribe(EVENTS, (ev) => {
    const gone = ev.event === 'worktree_removed' ? ev.data?.worktree?.path ?? ev.data?.workspace?.worktree?.checkout_path : null;
    if (typeof gone === 'string' && gone.startsWith('/')) { on.removed(gone, 'worktree_removed'); log(`worktree removed in herdr: ${gone}`); }
    if (ev.event === 'pane_exited' && typeof ev.data?.pane_id === 'string') on.exited(ev.data.pane_id);
    on.changed(ev.event);
  }, (err) => on.closed(err ? `herdr subscription failed: ${err.message}` : 'herdr socket closed', Boolean(err)));
  return {
    ...hostOver(herdr, { settings: s, socketPath, desiredPath: path.join(cfg.state_dir, 'desired.json'), configPath: cfg.file }),
    versions: {
      herdr: herdr.version(),
      plugin: TOML.parse(fs.readFileSync(path.join(__dirname, '../../../herdr-plugin/herdr-plugin.toml'), 'utf8')).version,
    },
  };
}

module.exports = {
  type: 'herdr', traits, placeholders: ['pane_id', 'herdr_name', 'session', 'workspace_id'],
  names: assignHerdrNames, settings, stateDir, open, hostOver,
};
