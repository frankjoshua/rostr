const test = require('node:test');
const assert = require('node:assert/strict');
const { observe, toObserved, ownerHints, workspaceTokens, paneTokens } = require('./observe');

// herdr 0.8.2 CLI stdout of `herdr workspace list`, `herdr pane list`, `herdr agent list`. w1 is a repo's main
// checkout, w3 a linked worktree from `herdr worktree create --label CIO-7`.
const WT = { repo_key: '/home/alice/src/app/.git', repo_name: 'app', repo_root: '/home/alice/src/app' };
const FIXTURE = {
  'workspace list': { id: 'cli:workspace:list', result: { type: 'workspace_list', workspaces: [
    { workspace_id: 'w1', number: 1, label: 'cio', focused: true, pane_count: 2, tab_count: 1, active_tab_id: 'w1:t1', agent_status: 'idle',
      worktree: { ...WT, checkout_path: '/home/alice/src/app', is_linked_worktree: false }, tokens: { mr_opened: '\u{F04C2} 3', Bad: 'x', ci: 'ok' } },
    { workspace_id: 'w2', number: 2, label: 'scratch', focused: false, pane_count: 1, tab_count: 1, active_tab_id: 'w2:t1', agent_status: 'done' },
    { workspace_id: 'w3', number: 3, label: 'CIO-7', focused: false, pane_count: 1, tab_count: 1, active_tab_id: 'w3:t1', agent_status: 'unknown',
      worktree: { ...WT, checkout_path: '/home/alice/.herdr/worktrees/app/w7', is_linked_worktree: true } },
  ] } },
  'pane list': { id: 'cli:pane:list', result: { type: 'pane_list', panes: [
    { pane_id: 'w1:p1', terminal_id: 't7', workspace_id: 'w1', tab_id: 'w1:t1', focused: false, agent_status: 'done', revision: 3, cwd: '/home/alice/agents/CIO' },
    { pane_id: 'w1:p2', terminal_id: 't8', workspace_id: 'w1', tab_id: 'w1:t1', focused: true, agent_status: 'working', revision: 9, cwd: '/home/alice/agents/CIO',
      tokens: { prompt: 'hello', ci: 'pane' }, agent: 'omp', agent_session: { source: 'herdr:omp', agent: 'omp', kind: 'id', value: 'S-omp-1' } },
    { pane_id: 'w2:p1', terminal_id: 't9', workspace_id: 'w2', tab_id: 'w2:t1', focused: false, agent_status: 'idle', revision: 1, cwd: '/tmp', agent: 'gemini' },
    { pane_id: 'w3:p1', terminal_id: 't10', workspace_id: 'w3', tab_id: 'w3:t1', focused: false, agent_status: 'unknown', revision: 0,
      cwd: '/home/alice/.herdr/worktrees/app/w7', foreground_cwd: '/home/alice/.herdr/worktrees/app/w7' },
  ] } },
  'agent list': { id: 'cli:agent:list', result: { type: 'agent_list', agents: [
    { name: 'cio', agent: 'omp', terminal_id: 't8', agent_status: 'working', workspace_id: 'w1', tab_id: 'w1:t1', pane_id: 'w1:p2', focused: true,
      state_change_seq: 4, revision: 9, cwd: '/home/alice/agents/CIO', tokens: { prompt: 'hello', ci: 'pane' }, agent_session: { source: 'herdr:omp', agent: 'omp', kind: 'id', value: 'S-omp-1' } },
    { agent: 'gemini', terminal_id: 't9', agent_status: 'idle', workspace_id: 'w2', tab_id: 'w2:t1', pane_id: 'w2:p1', focused: false, state_change_seq: 1, revision: 1, cwd: '/tmp' },
  ] } },
};
const cli = (args) => FIXTURE[args.join(' ')].result; // what cli.js cli() returns

test('observe maps herdr lists to instances; panes carry their workspace tokens and their own; workspaces and titles stay the adapter\'s', async () => {
  const W1_TOKENS = [{ source: 'herdr-workspace', name: 'ci', text: 'ok' }, { source: 'herdr-workspace', name: 'mr_opened', text: '\u{F04C2} 3' }];
  const P2_TOKENS = [{ source: 'herdr-pane', name: 'ci', text: 'pane' }, { source: 'herdr-pane', name: 'prompt', text: 'hello' }, ...W1_TOKENS];
  const { instances, workspaces, titles } = await observe(cli);
  assert.deepEqual(workspaces, [
    { workspace_id: 'w1', label: 'cio', checkout_path: null, repo_root: null, tokens: W1_TOKENS },
    { workspace_id: 'w2', label: 'scratch', checkout_path: null, repo_root: null, tokens: [] },
    { workspace_id: 'w3', label: 'CIO-7', checkout_path: '/home/alice/.herdr/worktrees/app/w7', repo_root: '/home/alice/src/app', tokens: [] },
  ]);
  assert.deepEqual(instances, [
    { id: 'w1:p1', uid: 't7', workspace_id: 'w1', workspace_label: 'cio', tokens: W1_TOKENS,
      focused: false, cwd: '/home/alice/agents/CIO', kind: null, name: null, status: null, session_id: null },
    { id: 'w1:p2', uid: 't8', workspace_id: 'w1', workspace_label: 'cio', tokens: P2_TOKENS,
      focused: true, cwd: '/home/alice/agents/CIO', kind: 'omp', name: 'cio', status: 'working', session_id: 'S-omp-1' },
    { id: 'w2:p1', uid: 't9', workspace_id: 'w2', workspace_label: 'scratch', tokens: [],
      focused: false, cwd: '/tmp', kind: 'gemini', name: null, status: 'idle', session_id: null },
    { id: 'w3:p1', uid: 't10', workspace_id: 'w3', workspace_label: 'CIO-7', tokens: [],
      focused: false, cwd: '/home/alice/.herdr/worktrees/app/w7', kind: null, name: null, status: null, session_id: null },
  ]);
  assert.deepEqual([...titles], []);
  const titled = await observe((args) => (args[0] === 'pane' ? { panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_title: 'rostr-sleep:42' }] } : cli(args)));
  assert.deepEqual([...titled.titles], [['w1:p1', 'rostr-sleep:42']]);
  assert.ok(!('terminal_title' in titled.instances[0]));
});

test('owner hints: only in a linked worktree; the agent its label names (settings.label), the repo\'s main checkout (settings.repo)', async () => {
  const label = /^([A-Za-z][A-Za-z_]*)-[0-9]+$/;
  const owners = async (settings) => (await observe(cli, settings)).instances.map((i) => i.owner);
  assert.deepEqual(await owners({}), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(await owners({ label }), [undefined, undefined, undefined, { name: 'CIO' }]);
  assert.deepEqual(await owners({ repo: true }), [undefined, undefined, undefined, { cwd: '/home/alice/src/app' }]);
  assert.deepEqual(await owners({ label, repo: true }), [undefined, undefined, undefined, { name: 'CIO', cwd: '/home/alice/src/app' }]);
  // a label the pattern does not match, or a workspace without one: the repo rule alone
  assert.deepEqual(ownerHints({ checkout_path: '/w', repo_root: '/r/', label: 'scratch' }, { label, repo: true }), { cwd: '/r' });
  assert.deepEqual(ownerHints({ checkout_path: '/w', repo_root: '/r', label: null }, { label }), null);
  assert.equal(ownerHints({ checkout_path: null, repo_root: '/r', label: 'CIO-7' }, { label, repo: true }), null);
  assert.equal(ownerHints(undefined, { label, repo: true }), null);
});

test('workspaceTokens, paneTokens: herdr {name: text} → tokens of that source, glyphs byte-exact', () => {
  const GLYPH = '\u{F04C2}';
  const t = (name, text, source = 'herdr-workspace') => ({ source, name, text });
  assert.deepEqual(workspaceTokens({ mr_opened: `${GLYPH} 3`, ci: 'ok', Bad: 'x', n: null }), [t('ci', 'ok'), t('mr_opened', `${GLYPH} 3`)]);
  assert.deepEqual(workspaceTokens(undefined), []);
  assert.deepEqual(workspaceTokens(['x']), []);
  assert.deepEqual(paneTokens({ prompt: 'hello', Bad: 'x' }), [t('prompt', 'hello', 'herdr-pane')]);
});

test('unknown herdr kinds are kept (they become untracked, never dropped)', () => {
  const o = toObserved([{ pane_id: 'w1:p1', workspace_id: 'w1', agent: 'cursor', agent_status: 'idle' }], [], []);
  assert.equal(o[0].kind, 'cursor');
  assert.equal(o[0].workspace_label, null);
  assert.deepEqual(o[0].tokens, []);
});

test('pane tokens come from agent list when pane list lacks them', () => {
  const o = toObserved([{ pane_id: 'w1:p1', workspace_id: 'w1' }], [{ pane_id: 'w1:p1', agent: 'omp', tokens: { a: 'x' } }], []);
  assert.deepEqual(o[0].tokens, [{ source: 'herdr-pane', name: 'a', text: 'x' }]);
});

test('a pane missing from agent list keeps its pane-list agent fields', () => {
  const o = toObserved([{ pane_id: 'w1:p1', workspace_id: 'w1', agent: 'claude', agent_status: 'blocked', agent_session: { value: 'S2' } }], [], []);
  assert.deepEqual([o[0].kind, o[0].status, o[0].session_id, o[0].name], ['claude', 'blocked', 'S2', null]);
});

test("a session ref left by another agent in the pane is not this agent's session", () => {
  // herdr 0.8.2 keeps a claude session ref on a pane after omp replaced claude there
  const stale = { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'C1' };
  const o = toObserved([{ pane_id: 'w1:p1', workspace_id: 'w1', agent: 'omp', agent_session: stale }], [], []);
  assert.equal(o[0].session_id, null);
});

test('a reply herdr did not answer with its list is no observation: observe throws instead of seeing no panes', async () => {
  const good = (args) => FIXTURE[args.join(' ')].result;
  // what cli.js cli() returns for a notice printed before the JSON, an empty reply, a renamed field
  for (const bad of ['notice: update available\n{"result":{}}', {}, { items: [] }, { panes: null, workspaces: {}, agents: 'none' }]) {
    for (const what of ['workspace', 'pane', 'agent']) {
      await assert.rejects(observe((args) => (args[0] === what ? bad : good(args))), { message: `herdr ${what} list: unexpected reply` }, JSON.stringify(bad));
    }
  }
  assert.deepEqual(await observe((args) => ({ [`${args[0]}s`]: [] })), { instances: [], workspaces: [], titles: new Map() }); // an empty herdr is an answer
});

test('folders and session references are cleaned as the desired ones are, so both sides compare one spelling', () => {
  const o = toObserved([
    { pane_id: 'w1:p1', workspace_id: 'w1', cwd: '/home/alice/src/app/', agent: 'claude', agent_session: { value: '--dangerously-skip-permissions' } },
    { pane_id: 'w1:p2', workspace_id: 'w1', cwd: 'relative', agent: 'claude', agent_session: { value: 'S1' } },
  ], [], []);
  assert.deepEqual(o.map((p) => [p.cwd, p.session_id]), [['/home/alice/src/app', null], [null, 'S1']]);
});

test('observe clears stale herdr agent state only for a recognized bare shell with no children; keeps live, exec-replaced, empty-list, and suspended agents', async () => {
  const SHELL = { process_info: { pane_id: 'w1:p2', shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: 'bash' }] } };
  const LIVE = { process_info: { pane_id: 'w2:p1', shell_pid: 200, foreground_process_group_id: 201, foreground_processes: [{ pid: 201, name: 'gemini' }] } };
  const EXEC_OMP = { process_info: { pane_id: 'w1:p2', shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: 'omp' }] } };
  const EMPTY_PROCS = { process_info: { pane_id: 'w1:p2', shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [] } };
  const emptyTree = () => ({ pids: new Set([100, 200]), children: new Map() });
  const suspendedTree = () => ({ pids: new Set([100, 200, 150]), children: new Map([[100, [{ pid: 150, command: 'omp' }]]]) });

  const observed = await observe((args) => {
    if (args[0] === 'pane' && args[1] === 'process-info') {
      if (args[3] === 'w1:p2') return SHELL;
      if (args[3] === 'w2:p1') return LIVE;
      throw new Error('unexpected probe of non-agent pane');
    }
    return cli(args);
  }, undefined, { tree: emptyTree });
  const p2 = observed.instances.find((i) => i.id === 'w1:p2');
  const g1 = observed.instances.find((i) => i.id === 'w2:p1');
  assert.deepEqual([p2.kind, p2.name, p2.status, p2.session_id], [null, null, null, null]);
  assert.deepEqual([g1.kind, g1.status], ['gemini', 'idle']);

  // Ctrl-Z suspended/background child under shell_pid: must NOT clear the agent.
  const suspended = await observe((args) => (args[0] === 'pane' && args[1] === 'process-info' ? SHELL : cli(args)), undefined, { tree: suspendedTree });
  assert.equal(suspended.instances.find((i) => i.id === 'w1:p2').kind, 'omp');

  // exec omp retaining shell_pid, or an empty foreground_processes list: NOT a bare shell.
  for (const info of [EXEC_OMP, EMPTY_PROCS]) {
    const kept = await observe((args) => (args[0] === 'pane' && args[1] === 'process-info' ? info : cli(args)), undefined, { tree: emptyTree });
    assert.equal(kept.instances.find((i) => i.id === 'w1:p2').kind, 'omp');
  }

  // A process-info or processTree error fails safe instead of declaring a live agent exited.
  const failSafe = await observe((args) => {
    if (args[0] === 'pane' && args[1] === 'process-info') throw new Error('timeout');
    return cli(args);
  }, undefined, { tree: emptyTree });
  assert.equal(failSafe.instances.find((i) => i.id === 'w1:p2').kind, 'omp');

  const noTree = await observe((args) => (args[0] === 'pane' && args[1] === 'process-info' ? SHELL : cli(args)), undefined, { tree: () => null });
  assert.equal(noTree.instances.find((i) => i.id === 'w1:p2').kind, 'omp');
});
