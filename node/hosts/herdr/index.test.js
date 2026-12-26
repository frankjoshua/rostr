'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const herdr = require('./index');
const { hostProblems, snapshotProblems } = require('../contract');
const { CHANNEL_TYPES } = require('../../channels');

// herdr 0.8.2 lists: one claude agent, one plain shell, in a workspace opened on a linked worktree
const LISTS = {
  workspace: { workspaces: [{ workspace_id: 'w1', label: 'CTO-7', tokens: { pr: '#12' }, worktree: { is_linked_worktree: true, checkout_path: '/home/alice/wt/cto-7', repo_root: '/home/alice/app' } }] },
  pane: { panes: [
    { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 't1', cwd: '/home/alice/wt/cto-7', focused: true, agent: 'claude', agent_status: 'working', terminal_title: 'claude' },
    { pane_id: 'w1:p2', workspace_id: 'w1', terminal_id: 't2', cwd: '/home/alice/wt/cto-7', focused: false },
  ] },
  agent: { agents: [{ pane_id: 'w1:p1', agent: 'claude', name: 'cto-7', agent_status: 'working', agent_session: { agent: 'claude', value: 'S1' } }] },
};
const cli = (args) => LISTS[args[0]];
const open = (settings = {}) => herdr.hostOver({ cli, read: async (args) => cli(args) }, {
  settings: herdr.settings(settings), socketPath: '/run/herdr.sock', desiredPath: '/state/desired.json', configPath: '/config/node.toml',
});

test('the herdr host keeps the adapter contract: a method per trait, a neutral snapshot', async () => {
  const host = open();
  assert.deepEqual(hostProblems(herdr, host), []);
  const snapshot = await host.observe();
  assert.deepEqual(snapshotProblems(snapshot), []);
  assert.deepEqual(snapshot.instances.map((p) => [p.id, p.uid, p.kind, p.name, p.status, p.session_id, p.workspace_label]), [
    ['w1:p1', 't1', 'claude', 'cto-7', 'working', 'S1', 'CTO-7'],
    ['w1:p2', 't2', null, null, null, null, 'CTO-7'],
  ]);
});

test('a node serves one herdr session: its id, and what its panes are reached and linked by', async () => {
  const host = open({ session: 'work2' });
  assert.equal(host.id, 'work2');
  assert.equal(host.where, 'herdr=/run/herdr.sock session=work2'); // loop.log's first line ends "session=<s> state=<dir>"
  const [agent, shell] = (await host.observe()).instances;
  const channel = host.channel(agent);
  assert.deepEqual(channel, { type: 'herdr-pane', config: { herdr_session: 'work2', socket_path: '/run/herdr.sock', pane_id: 'w1:p1', herdr_name: 'cto-7' } });
  CHANNEL_TYPES['herdr-pane'].validate(channel.config); // what the report builds its observed channel from
  assert.equal(host.channel(shell), null); // an exited agent's pane is a plain shell: no way to reach it
  // a sleeping agent's pane shows no named agent and is still where a person reaches it
  assert.equal(host.channel({ ...shell, asleep: { agent_id: 'a', asleep_at: new Date(0).toISOString() } }).config.pane_id, 'w1:p2');
  assert.deepEqual(host.linkValues(agent), { pane_id: 'w1:p1', herdr_name: 'cto-7', session: 'work2', workspace_id: 'w1' });
  assert.deepEqual(Object.keys(host.linkValues(agent)), herdr.placeholders);
});

test("[host] label and repo: how a worktree's agent is told to be someone's worker", async () => {
  const owner = async (settings) => (await open(settings).observe()).instances[0].owner;
  assert.equal(await owner({}), undefined);
  assert.deepEqual(await owner({ label: '^([A-Za-z]+)-[0-9]+$' }), { name: 'CTO' });
  assert.deepEqual(await owner({ repo: true }), { cwd: '/home/alice/app' });
  assert.deepEqual(await owner({ label: '^([A-Za-z]+)-[0-9]+$', repo: true }), { name: 'CTO', cwd: '/home/alice/app' });
});

test('traits: herdr forgets what ended, launches and names its panes, and reports the programs own sessions', () => {
  assert.deepEqual(herdr.traits, { can: ['launch', 'rename', 'relabel', 'close', 'sleep'], describes: 'rostr', durable: false, sessions: 'native',
    reads: ['usage', 'model', 'effort'], idlePassMs: 10_000 });
});
