const test = require('node:test');
const assert = require('node:assert/strict');
const { execute } = require('../../execute');
const { herdrActions, shellLine, isFreeShell } = require('./actions');
const { herdrSleep, screenProcess } = require('./sleep');
const { observe } = require('./observe');
const { HerdrError } = require('./cli');

const ID = '0192f1c4-5a6b-7c8d-9e0f-00000000a3f9'; // last 6 hex characters: 00a3f9
const SHELL = { process_info: { pane_id: 'x', shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: 'bash' }] } };
const BUSY = { process_info: { pane_id: 'x', shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ pid: 200, name: 'vim' }] } };

// A scripted herdr: script(args) returns the CLI result or throws; every call is recorded as one string.
function fakeHerdr(script) {
  const calls = [];
  const cli = (args) => { calls.push(args.join(' ')); return script(args) ?? {}; };
  return { cli, calls };
}
const base = { observed: [], workspaces: [], desired: [], bindings: {}, backoff: {}, clock: () => 0, sleep: async () => {} };
// What a pass does with reconcile's actions on herdr: the engine's executor over this adapter's methods and a
// scripted herdr. observed, workspaces: the pass's snapshot.
function applyActions(actions, ctx) {
  const { cli, observed, workspaces, signal, processTree, desiredPath = '/state/desired.json', configPath = '/config/node.toml', canRunScreen = true, folderExists = () => true, ...rest } = ctx;
  const acts = herdrActions({ cli, screenIn: (info, id) => !!screenProcess(info, desiredPath, id), folderExists });
  const sleeping = herdrSleep({ cli, settings: {}, desiredPath, configPath, launch: acts.launch, place: acts.place, signal, tree: processTree, canRunScreen, folderExists });
  return execute(actions, { ...rest, host: { observe: () => observe(cli, {}), ...acts, ...sleeping }, snapshot: { instances: observed, workspaces, titles: new Map() } });
}
const launchCio = { type: 'launch', id: ID, name: 'cio', kind: 'claude', cwd: '/a', workspace_label: 'cio', argv: ['cl'], resume_args: [], env: {} };

test('shellLine: env K=V then argv, single-quoted', () => {
  assert.equal(shellLine(['cl', '--resume', "a'b"], { CLAUDE_CONFIG_DIR: '/home/j/.claude-x' }),
    "env 'CLAUDE_CONFIG_DIR=/home/j/.claude-x' 'cl' '--resume' 'a'\\''b'");
  assert.equal(shellLine(['cl'], {}), "'cl'");
});

test('isFreeShell: a recognized shell alone owns the foreground', () => {
  assert.equal(isFreeShell(SHELL.process_info), true);
  assert.equal(isFreeShell({ shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: '-zsh' }] }), true);
  assert.equal(isFreeShell(BUSY.process_info), false);
  assert.equal(isFreeShell({ shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [] }), false);
  assert.equal(isFreeShell({ shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: 'omp' }] }), false);
  assert.equal(isFreeShell({ pane_id: 'x' }), false);
});

test('bind, unbind, record_session, rename, relabel', async () => {
  const { cli, calls } = fakeHerdr(() => ({}));
  const r = await applyActions([
    { type: 'unbind', id: 'old' },
    { type: 'bind', id: ID, instance_id: 'w1:p1' },
    { type: 'rename', id: ID, instance_id: 'w1:p1', name: 'cio' },
    { type: 'relabel', id: ID, workspace_id: 'w1', label: 'cio' },
    { type: 'record_session', id: ID, session_id: 'S1' },
  ], { ...base, cli, bindings: { old: { instance_id: 'w9:p9' } } });
  assert.deepEqual(calls, ['agent rename w1:p1 cio', 'workspace rename w1 cio']);
  assert.deepEqual(r.bindings, { [ID]: { instance_id: 'w1:p1' } });
  assert.deepEqual(r.sessions, [{ agent_id: ID, session_id: 'S1' }]);
  assert.deepEqual(r.results, [
    { agent_id: ID, type: 'renamed', detail: { instance_id: 'w1:p1', name: 'cio' } },
    { agent_id: ID, type: 'relabeled', detail: { workspace_id: 'w1', label: 'cio' } },
  ]);
});

test('hold → no launch for 20 s, a longer backoff and its failure count kept; release clears it', async () => {
  const { cli } = fakeHerdr(() => ({}));
  const ctx = { ...base, cli, clock: () => 1_000 };
  let r = await applyActions([{ type: 'hold', id: ID }], ctx);
  assert.deepEqual(r.backoff[ID], { until: 21_000, fails: 0, held: true });
  r = await applyActions([{ type: 'hold', id: ID }], { ...ctx, backoff: { [ID]: { until: 300_000, fails: 4 } } });
  assert.deepEqual(r.backoff[ID], { until: 300_000, fails: 4, held: true });
  r = await applyActions([{ type: 'release', id: ID }], { ...ctx, backoff: r.backoff });
  assert.deepEqual(r.backoff, {});
  r = await applyActions([{ type: 'hold', id: ID }], { ...ctx, holdMs: 5_000 }); // ROSTR_HOLD_MS
  assert.deepEqual(r.backoff[ID], { until: 6_000, fails: 0, held: true });
});

test('rename: agent_name_taken → id-suffixed name, reported', async () => {
  const { cli, calls } = fakeHerdr((args) => {
    if (args[0] === 'agent' && args[1] === 'rename' && args[3] === 'cio') throw new HerdrError('herdr agent rename: agent_name_taken …', 'agent_name_taken');
  });
  const r = await applyActions([{ type: 'rename', id: ID, instance_id: 'w1:p1', name: 'cio' }], { ...base, cli });
  assert.deepEqual(calls, ['agent rename w1:p1 cio', 'agent rename w1:p1 cio-00a3f9']);
  assert.deepEqual(r.results[0].detail, { instance_id: 'w1:p1', name: 'cio-00a3f9', wanted: 'cio', reason: 'agent_name_taken' });
});

test('rename: other herdr errors are logged, not reported, and do not stop later actions', async () => {
  const logs = [];
  const { cli, calls } = fakeHerdr((args) => { if (args[1] === 'rename' && args[0] === 'agent') throw new HerdrError('x', 'agent_not_found'); });
  const r = await applyActions([
    { type: 'rename', id: ID, instance_id: 'w1:p1', name: 'cio' },
    { type: 'relabel', id: ID, workspace_id: 'w1', label: 'cio' },
  ], { ...base, cli, log: (m) => logs.push(m) });
  assert.deepEqual(calls, ['agent rename w1:p1 cio', 'workspace rename w1 cio']);
  assert.deepEqual(r.results.map((x) => x.type), ['relabeled']);
  assert.match(logs[0], /^rename .* failed: x$/);
});

test('launch in a new workspace: create → root pane → run → detect → rename → bind → session', async () => {
  let detected = false;
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { type: 'workspace_created', workspace: { workspace_id: 'w7' }, tab: { tab_id: 'w7:t1' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'agent list') return { agents: detected ? [{ pane_id: 'w7:p1', agent: 'claude', agent_status: 'idle', agent_session: { value: 'NEW' } }] : [] };
  });
  const slept = [];
  const r = await applyActions([launchCio], { ...base, cli, sleep: async (ms) => { slept.push(ms); detected = true; } });
  assert.deepEqual(slept, [3_000]);
  assert.deepEqual(calls, [
    'workspace create --cwd /a --label cio --no-focus',
    "pane run w7:p1 'cl'",
    'agent list', 'agent list', 'pane process-info --pane w7:p1',
    'agent rename w7:p1 cio',
  ]);
  assert.deepEqual(r.bindings, { [ID]: { instance_id: 'w7:p1' } });
  assert.deepEqual(r.sessions, [{ agent_id: ID, session_id: 'NEW' }]);
  assert.deepEqual(r.results, [{ agent_id: ID, type: 'launched', detail: { instance_id: 'w7:p1', workspace_id: 'w7', name: 'cio' } }]);
});

test('detection polls every pollMs (ROSTR_DETECT_POLL_MS) when given', async () => {
  let detected = false;
  const { cli } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { type: 'workspace_created', workspace: { workspace_id: 'w7' }, tab: { tab_id: 'w7:t1' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'agent list') return { agents: detected ? [{ pane_id: 'w7:p1', agent: 'claude', agent_status: 'idle' }] : [] };
  });
  const slept = [];
  await applyActions([launchCio], { ...base, cli, pollMs: 500, sleep: async (ms) => { slept.push(ms); detected = true; } });
  assert.deepEqual(slept, [500]);
});

test('launch reuses a free shell pane with the same cwd; busy or other-cwd panes are skipped', async () => {
  let started = false;
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'pane run') started = true;
    if (c === 'pane process-info') {
      if (args[3] === 'w1:p1') return BUSY;
      return started ? { process_info: { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [{ pid: 400, name: 'claude' }] } } : SHELL;
    }
    if (c === 'agent list') return { agents: started ? [{ pane_id: 'w1:p3', agent: 'claude' }] : [] };
  });
  await applyActions([launchCio], {
    ...base, cli,
    workspaces: [{ workspace_id: 'w1', label: 'cio' }],
    observed: [
      { id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: null },
      { id: 'w1:p2', workspace_id: 'w1', cwd: '/elsewhere', kind: null },
      { id: 'w1:p3', workspace_id: 'w1', cwd: '/a', kind: null },
    ],
  });
  assert.deepEqual(calls.slice(0, 4), ['pane process-info --pane w1:p1', 'pane process-info --pane w1:p3', 'agent list', "pane run w1:p3 'cl'"]);
  assert.ok(!calls.some((c) => c.startsWith('pane split') || c.startsWith('workspace create')));
});

test('launch splits the first pane when no free shell exists; a resume reports resumed', async () => {
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'pane split') return { type: 'pane_info', pane: { pane_id: 'w1:p2' } };
    if (c === 'agent list') return { agents: [{ pane_id: 'w1:p2', agent: 'claude', agent_session: { value: 'S1' } }] };
  });
  const r = await applyActions([{ ...launchCio, argv: ['cl', '--resume', 'S1'], resume_args: ['--resume', 'S1'], env: { A: '1' } }], {
    ...base, cli,
    workspaces: [{ workspace_id: 'w1', label: 'cio' }],
    observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: 'codex' }],
    desired: [{ id: ID, session_id: 'S1' }],
  });
  assert.ok(calls.includes('pane split w1:p1 --direction right --cwd /a --no-focus'));
  assert.ok(calls.includes("pane run w1:p2 env 'A=1' 'cl' '--resume' 'S1'"));
  assert.deepEqual(r.sessions, []);
  assert.deepEqual(r.results[0], { agent_id: ID, type: 'resumed', detail: { instance_id: 'w1:p2', workspace_id: 'w1', name: 'cio', session_changed: false } });
});

// herdr answers a split for a missing folder with a pane in the home folder: asked on every pass, that piled up
// thousands of shells in one session.
test('an agent whose folder is gone gets no pane: asleep it stays so, launched it reports the folder', async () => {
  const at = '1970-01-01T00:00:10.000Z';
  const { cli, calls } = fakeHerdr(() => assert.fail('no herdr call needed'));
  const ctx = { ...base, cli, folderExists: (folder) => folder !== '/a',
    observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/home/alice', kind: null }], workspaces: [{ workspace_id: 'w1', label: 'cio' }],
    desired: [{ id: ID, cwd: '/a', enabled: true, asleep_at: at }] };
  const asleep = await applyActions([{ ...launchCio, type: 'sleep', kind: 'omp', instance_id: null, uid: null, asleep_at: at }], ctx);
  assert.deepEqual([asleep.bindings, asleep.results, asleep.wakeRequests], [{}, [], []]);
  const launch = await applyActions([launchCio], ctx);
  assert.deepEqual(launch.results.map((r) => [r.type, r.detail.error]), [['launch_failed', 'folder /a does not exist']]);
  assert.equal(launch.backoff[ID].fails, 1);
  assert.deepEqual(calls, []);
});

test('two launches into one new workspace: one create, the second splits the root pane', async () => {
  const ID2 = '0192f1c4-5a6b-7c8d-9e0f-0000000bb001';
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'pane split') return { pane: { pane_id: 'w7:p2' } };
    if (c === 'agent list') return { agents: [{ pane_id: 'w7:p1', agent: 'claude' }, { pane_id: 'w7:p2', agent: 'claude' }] };
  });
  const r = await applyActions([launchCio, { ...launchCio, id: ID2, name: 'cio-2' }], { ...base, cli });
  assert.equal(calls.filter((c) => c.startsWith('workspace create')).length, 1);
  assert.ok(calls.includes('pane split w7:p1 --direction right --cwd /a --no-focus'));
  assert.deepEqual(r.bindings, { [ID]: { instance_id: 'w7:p1' }, [ID2]: { instance_id: 'w7:p2' } });
});

test('launch: rename clash after detection falls back to the suffixed name', async () => {
  const { cli } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'agent list') return { agents: [{ pane_id: 'w7:p1', agent: 'claude' }] };
    if (c === 'agent rename' && args[3] === 'cio') throw new HerdrError('taken', 'agent_name_taken');
  });
  const r = await applyActions([launchCio], { ...base, cli });
  assert.equal(r.results[0].detail.name, 'cio-00a3f9');
});

test("launch: a session ref from another agent kind is not recorded", async () => {
  const { cli } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'agent list') return { agents: [{ pane_id: 'w7:p1', agent: 'claude', agent_session: { agent: 'codex', value: 'X1' } }] };
  });
  const r = await applyActions([launchCio], { ...base, cli });
  assert.deepEqual(r.sessions, []);
});

test('launch: a resume that exits at once is retried in the same pane without the resume args', async () => {
  let runs = 0;
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'pane run') runs += 1;
    if (c === 'pane process-info') return runs === 1 ? SHELL : BUSY; // the resume exited; the fresh start runs
    if (c === 'agent list') return { agents: runs === 2 ? [{ pane_id: 'w7:p1', agent: 'claude', agent_session: { value: 'NEW' } }] : [] };
  });
  const r = await applyActions([{ ...launchCio, argv: ['cl', '--resume', 'OLD'], resume_args: ['--resume', 'OLD'] }], { ...base, cli, desired: [{ id: ID, session_id: 'OLD' }] });
  assert.deepEqual(calls.filter((c) => c.startsWith('pane run')), ["pane run w7:p1 'cl' '--resume' 'OLD'", "pane run w7:p1 'cl'"]);
  assert.deepEqual(r.sessions, [{ agent_id: ID, session_id: 'NEW' }]);
  assert.deepEqual(r.results, [{ agent_id: ID, type: 'launched', detail: { instance_id: 'w7:p1', workspace_id: 'w7', name: 'cio', resume_failed: 'OLD' } }]);
  assert.deepEqual(r.bindings, { [ID]: { instance_id: 'w7:p1' } });
});

test('launch: a continue with nothing to continue is retried fresh; a continue that runs is launched, continued', async () => {
  let runs = 0;
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'pane run') runs += 1;
    if (c === 'pane process-info') return runs === 1 ? SHELL : BUSY;
    if (c === 'agent list') return { agents: runs === 2 ? [{ pane_id: 'w7:p1', agent: 'claude', agent_session: { value: 'NEW' } }] : [] };
  });
  const fresh = await applyActions([{ ...launchCio, argv: ['cl', '--continue'], resume_args: ['--continue'] }], { ...base, cli });
  assert.deepEqual(calls.filter((c) => c.startsWith('pane run')), ["pane run w7:p1 'cl' '--continue'", "pane run w7:p1 'cl'"]);
  assert.deepEqual(fresh.results[0].detail.resume_failed, '--continue');
  assert.equal(fresh.results[0].type, 'launched');

  const { cli: cli2 } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'agent list') return { agents: [{ pane_id: 'w7:p1', agent: 'claude', agent_session: { value: 'OLD-IN-FOLDER' } }] };
  });
  const continued = await applyActions([{ ...launchCio, argv: ['cl', '--continue'], resume_args: ['--continue'] }], { ...base, cli: cli2 });
  assert.deepEqual(continued.results[0], { agent_id: ID, type: 'launched', detail: { instance_id: 'w7:p1', workspace_id: 'w7', name: 'cio', continued: true } });
  assert.deepEqual(continued.sessions, [{ agent_id: ID, session_id: 'OLD-IN-FOLDER' }]);
});

test('launch: an agent that exits at once without resume args fails without waiting out the timeout', async () => {
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'pane process-info') return SHELL;
    if (c === 'agent list') return { agents: [] };
  });
  const r = await applyActions([launchCio], { ...base, cli });
  assert.equal(calls.filter((c) => c === 'agent list').length, 2);
  assert.equal(r.results[0].type, 'launch_failed');
  assert.equal(r.results[0].detail.error, 'claude exited before herdr detected it');
});

test('launch timeout → launch_failed, binding cleared, backoff 30 s doubling to a 10 min cap', async () => {
  const { cli } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'agent list') return { agents: [] };
  });
  const ctx = { ...base, cli, waitMs: 0, bindings: { [ID]: { instance_id: 'gone' } } };
  let r = await applyActions([launchCio], ctx);
  assert.deepEqual(r.backoff[ID], { until: 30_000, fails: 1, instance_id: 'w7:p1' }); // the pane its program may still run in
  assert.equal(r.bindings[ID], undefined);
  assert.deepEqual(r.results, [{ agent_id: ID, type: 'launch_failed', detail: { instance_id: 'w7:p1', error: 'no claude agent detected within 0 s', retry_at: '1970-01-01T00:00:30.000Z' } }]);
  r = await applyActions([launchCio], { ...ctx, backoff: { [ID]: { until: 0, fails: 1 } } });
  assert.equal(r.backoff[ID].until, 60_000);
  r = await applyActions([launchCio], { ...ctx, backoff: { [ID]: { until: 0, fails: 6 } } });
  assert.deepEqual(r.backoff[ID], { until: 600_000, fails: 7, instance_id: 'w7:p1' });
});

test('launch error from herdr → launch_failed with backoff; later actions still run', async () => {
  const { cli, calls } = fakeHerdr((args) => {
    if (args[0] === 'workspace' && args[1] === 'create') throw new HerdrError('herdr workspace create: invalid_cwd no such dir', 'invalid_cwd');
  });
  const r = await applyActions([launchCio, { type: 'relabel', id: 'x', workspace_id: 'w2', label: 'y' }], { ...base, cli });
  assert.equal(r.results[0].type, 'launch_failed');
  assert.equal(r.results[0].detail.instance_id, null);
  assert.equal(r.backoff[ID].fails, 1);
  assert.equal(calls.at(-1), 'workspace rename w2 y');
});

test('launch never takes a pane bound to another agent (one held there after it quit); its own pane it reuses', async () => {
  const OTHER = '0192f1c4-5a6b-7c8d-9e0f-0000000bb001';
  const makeScript = () => {
    const running = new Set();
    return (args) => {
      const c = args.slice(0, 2).join(' ');
      if (c === 'pane run') running.add(args[2]);
      if (c === 'pane process-info') {
        return running.has(args[3])
          ? { process_info: { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [{ pid: 400, name: 'claude' }] } }
          : SHELL;
      }
      if (c === 'pane split') return { pane: { pane_id: 'w1:p2' } };
      if (c === 'agent list') return { agents: [...running].map((pane_id) => ({ pane_id, agent: 'claude' })) };
    };
  };
  const world = { ...base, workspaces: [{ workspace_id: 'w1', label: 'cio' }], observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: null }] };
  const other = fakeHerdr(makeScript());
  const r = await applyActions([launchCio], { ...world, cli: other.cli, bindings: { [OTHER]: { instance_id: 'w1:p1' } } });
  assert.deepEqual(other.calls.filter((c) => c.startsWith('pane run')), ["pane run w1:p2 'cl'"]);
  assert.deepEqual(r.bindings, { [OTHER]: { instance_id: 'w1:p1' }, [ID]: { instance_id: 'w1:p2' } });
  const own = fakeHerdr(makeScript());
  await applyActions([launchCio], { ...world, cli: own.cli, bindings: { [ID]: { instance_id: 'w1:p1' } } });
  assert.deepEqual(own.calls.filter((c) => c.startsWith('pane run')), ["pane run w1:p1 'cl'"]);
});

test('a launch herdr never detected leaves its program running: no second copy while that pane is busy', async () => {
  let busy = true;
  const { cli, calls } = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (c === 'pane split') return { pane: { pane_id: 'w7:p2' } };
    if (c === 'pane process-info') return busy ? BUSY : SHELL;
    if (c === 'agent list') return { agents: [] };
  });
  const started = () => calls.filter((c) => c.startsWith('pane run')).length;
  let r = await applyActions([launchCio], { ...base, cli, waitMs: 0 });
  assert.deepEqual(r.backoff[ID], { until: 30_000, fails: 1, instance_id: 'w7:p1' });
  assert.equal(started(), 1);
  // the retries: herdr still shows the pane, and something other than its shell runs in it
  const world = { ...base, cli, waitMs: 0, workspaces: [{ workspace_id: 'w7', label: 'cio' }], observed: [{ id: 'w7:p1', workspace_id: 'w7', cwd: '/a', kind: null }] };
  // A stale server binding makes the next pass hold this pane again; keep the failed launch's identity through it.
  r = await applyActions([{ type: 'hold', id: ID }], { ...world, backoff: r.backoff, bindings: { [ID]: { instance_id: 'w7:p1' } } });
  for (const fails of [2, 3]) {
    r = await applyActions([launchCio], { ...world, backoff: r.backoff });
    assert.equal(started(), 1, 'no second copy');
    assert.deepEqual(r.backoff[ID], { until: 30_000 * 2 ** (fails - 1), fails, instance_id: 'w7:p1' });
    assert.deepEqual(r.results, [{ agent_id: ID, type: 'launch_failed', detail: { instance_id: 'w7:p1', error: 'the program started in w7:p1 is still running, undetected by herdr', retry_at: new Date(r.backoff[ID].until).toISOString() } }]);
  }
  assert.ok(!calls.some((c) => c.startsWith('pane split')));
  // the program ended (the pane is a free shell again), or the pane was closed: the launch is tried again
  busy = false;
  await applyActions([launchCio], { ...world, backoff: r.backoff });
  assert.equal(started(), 2);
  busy = true;
  await applyActions([launchCio], { ...base, cli, waitMs: 0, backoff: r.backoff });
  assert.equal(started(), 3);
});

test('a failed launch does not block its agent after another agent has taken its old pane', async () => {
  const other = 'other-agent';
  const running = new Set(['w1:p1']);
  const { cli, calls } = fakeHerdr((args) => {
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'pane run') running.add(args[2]);
    if (cmd === 'pane process-info') return running.has(args[3]) ? BUSY : SHELL;
    if (cmd === 'pane split') return { pane: { pane_id: 'w1:p2' } };
    if (cmd === 'agent list') return { agents: [{ pane_id: 'w1:p2', agent: 'claude' }] };
  });
  const out = await applyActions([launchCio], { ...base, cli,
    workspaces: [{ workspace_id: 'w1', label: 'cio' }],
    observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: 'claude' }],
    bindings: { [other]: { instance_id: 'w1:p1' } },
    backoff: { [ID]: { until: 0, fails: 1, instance_id: 'w1:p1' } } });
  assert.deepEqual(calls.filter((c) => c.startsWith('pane run')), ["pane run w1:p2 'cl'"]);
  assert.deepEqual(out.bindings, { [other]: { instance_id: 'w1:p1' }, [ID]: { instance_id: 'w1:p2' } });
  assert.equal(out.results[0].type, 'launched');
});

const expiryAt = new Date(1000).toISOString();
const expireAction = {
  type: 'expire', id: ID, expires_at: expiryAt, instance_id: 'w1:p1',
  identity: { kind: 'claude', name: 'cio', cwd: '/a', session_id: 'S1', uid: 't1' },
};
function expiryHerdr({ shell = false, busy = false, session = 'S1', terminal = 't1', name = 'cio', duplicate = false, missing = false, closeFails = false } = {}) {
  return fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace list') return { workspaces: [{ workspace_id: 'w1', label: 'shared' }] };
    if (c === 'pane list') return { panes: missing ? [] : [
      { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: terminal, cwd: '/a', agent: shell ? null : 'claude' },
      { pane_id: 'w1:p2', workspace_id: 'w1', terminal_id: 'sibling', cwd: '/unrelated', agent: 'claude' },
      ...(duplicate ? [{ pane_id: 'w2:p1', workspace_id: 'w2', terminal_id: 'duplicate', cwd: '/a', agent: 'claude' }] : []),
    ] };
    if (c === 'agent list') return { agents: shell || missing ? [] : [
      { pane_id: 'w1:p1', agent: 'claude', name, agent_status: 'working', agent_session: { value: session } },
      ...(duplicate ? [{ pane_id: 'w2:p1', agent: 'claude', agent_session: { value: session } }] : []),
    ] };
    if (c === 'pane process-info') return (busy || !shell) ? BUSY : SHELL;
    if (c === 'pane close' && closeFails) throw new Error('close refused');
  });
}
const expiryContext = (cli, over = {}) => ({
  ...base, cli, clock: () => 1000, desired: [{ id: ID, expires_at: expiryAt }],
  bindings: { [ID]: { instance_id: 'w1:p1', uid: 't1' } }, ...over,
});

test('expiry rechecks identity then closes only the working agent pane; intent is persisted before close', async () => {
  const h = expiryHerdr();
  let saved = false;
  const out = await applyActions([expireAction], expiryContext(h.cli, {
    beforeExpire: (backoff) => {
      assert.deepEqual(backoff[ID].expiring, { expires_at: expiryAt, instance_id: 'w1:p1' });
      assert.ok(!h.calls.includes('pane close w1:p1'));
      saved = true;
    },
  }));
  assert.equal(saved, true);
  assert.deepEqual(h.calls, [
    'workspace list', 'pane list', 'agent list',
    'pane process-info --pane w1:p1', 'pane process-info --pane w1:p2',
    'pane close w1:p1',
  ]);
  assert.deepEqual(out.bindings, {});
  assert.deepEqual(out.results, [{ agent_id: ID, type: 'expired', detail: { expires_at: expiryAt, instance_id: 'w1:p1' } }]);
});

test('an expiry batch receives a deadline cancellation before closing the remaining agent', async () => {
  const h = expiryHerdr();
  const desired = [{ id: ID, expires_at: expiryAt }, { id: 'other', expires_at: expiryAt }];
  const other = {
    ...expireAction, id: 'other', instance_id: 'w1:p2',
    identity: { kind: 'claude', name: 'other', cwd: '/unrelated', session_id: 'S2', uid: 'sibling' },
  };
  const cli = (args) => {
    const value = h.cli(args);
    if (args[0] === 'agent' && args[1] === 'list') {
      value.agents.push({ pane_id: 'w1:p2', agent: 'claude', name: 'other', agent_status: 'working', agent_session: { value: 'S2' } });
    }
    return value;
  };
  const out = await applyActions([expireAction, other], expiryContext(cli, {
    desired, getAgent: (id) => desired.find((a) => a.id === id),
    bindings: {
      [ID]: { instance_id: 'w1:p1', uid: 't1' },
      other: { instance_id: 'w1:p2', uid: 'sibling' },
    },
    beforeExpire: () => { setImmediate(() => { desired[1].expires_at = null; }); },
  }));
  assert.deepEqual(h.calls.filter((c) => c.startsWith('pane close')), ['pane close w1:p1']);
  assert.deepEqual(out.bindings, { other: { instance_id: 'w1:p2', uid: 'sibling' } });
  assert.deepEqual(out.results.map((r) => [r.agent_id, r.type]), [[ID, 'expired']]);
});

test('expiry closes a known free shell only, never its unrelated foreground program', async () => {
  for (const busy of [false, true]) {
    const h = expiryHerdr({ shell: true, busy });
    const out = await applyActions([expireAction], expiryContext(h.cli));
    assert.equal(out.results[0].type, busy ? 'expire_failed' : 'expired');
    assert.equal(h.calls.includes('pane close w1:p1'), !busy);
  }
});

test("expiry closes the pane of the agent's own sleep screen, though herdr still lists the omp that ran there; never one with other work in front", async () => {
  const SCREEN = require.resolve('../../sleep-screen');
  const screenJob = (agentId) => ({ process_info: { shell_pid: 100, foreground_process_group_id: 300,
    foreground_processes: [{ pid: 300, name: 'node', argv: ['node', SCREEN, '/state/desired.json', agentId, expiryAt, '/config/node.toml'] }] } });
  // what the pass saw and planned from: the screen, no agent; herdr itself still answers with the stale omp
  const asleep = { id: 'w1:p1', uid: 't1', workspace_id: 'w1', cwd: '/a', kind: null, name: null, status: 'asleep', session_id: null, asleep: { agent_id: ID, asleep_at: expiryAt } };
  const action = { ...expireAction, identity: { kind: null, name: null, cwd: '/a', session_id: null, uid: 't1' } };
  for (const [front, closes] of [[screenJob(ID), true], [SHELL, true], [screenJob('another-agent'), false], [BUSY, false]]) {
    const h = fakeHerdr((args) => (args.slice(0, 2).join(' ') === 'pane process-info' ? front : undefined));
    const out = await applyActions([action], expiryContext(h.cli, { observe: async () => [asleep] }));
    assert.equal(out.results[0].type, closes ? 'expired' : 'expire_failed');
    assert.deepEqual(h.calls, ['pane process-info --pane w1:p1', ...(closes ? ['pane close w1:p1'] : [])]);
    if (!closes) assert.equal(out.results[0].detail.error, 'pane w1:p1 has unrelated foreground work');
  }
});

test('expiry recheck refuses replacement terminals, native sessions, new conflicts and shared bindings', async () => {
  for (const options of [{ terminal: 'replacement' }, { session: 'replacement' }, { name: 'replacement' }, { duplicate: true }]) {
    const h = expiryHerdr(options);
    const out = await applyActions([expireAction], expiryContext(h.cli));
    assert.equal(out.results[0].type, 'expire_failed');
    assert.ok(!h.calls.some((c) => c.startsWith('pane close')));
  }
  const h = expiryHerdr();
  const out = await applyActions([expireAction], expiryContext(h.cli, { bindings: { other: { instance_id: 'w1:p1' } } }));
  assert.equal(out.results[0].type, 'expire_failed');
  assert.ok(!h.calls.includes('pane close w1:p1'));
});

test('expiry tolerates already absent panes and agents without issuing any close', async () => {
  const h = expiryHerdr({ missing: true });
  const out = await applyActions([expireAction], expiryContext(h.cli));
  assert.equal(out.results[0].type, 'expired');
  assert.ok(!h.calls.includes('pane close w1:p1'));
  const noPane = await applyActions([{ ...expireAction, instance_id: null, identity: null }], expiryContext(() => assert.fail('no herdr call needed')));
  assert.deepEqual(noPane.results[0].detail, { expires_at: expiryAt, instance_id: null });
});

test('expiry close or durable-intent failures report failure, preserve the binding, and retry successfully', async () => {
  for (const writeFails of [false, true]) {
    const h = expiryHerdr({ closeFails: !writeFails });
    const logs = [];
    const out = await applyActions([expireAction], expiryContext(h.cli, {
      log: (s) => logs.push(s), beforeExpire: () => { if (writeFails) throw new Error('disk full'); },
    }));
    assert.equal(out.results[0].type, 'expire_failed');
    assert.equal(out.bindings[ID].instance_id, 'w1:p1');
    assert.equal(logs.length, 1);
    if (writeFails) assert.ok(!h.calls.includes('pane close w1:p1'));
    const retry = expiryHerdr();
    const done = await applyActions([expireAction], expiryContext(retry.cli, { bindings: out.bindings, backoff: out.backoff }));
    assert.equal(done.results[0].type, 'expired');
  }
});

test('a changed deadline invalidates queued expiry; expired launch, rename and relabel actions do nothing', async () => {
  const h = expiryHerdr();
  const changed = await applyActions([expireAction], expiryContext(h.cli, {
    getAgent: () => ({ id: ID, expires_at: new Date(1001).toISOString() }),
  }));
  assert.deepEqual(changed.results, []);
  assert.deepEqual(h.calls, []);
  const expired = await applyActions([
    launchCio, { type: 'rename', id: ID, instance_id: 'w1:p1', name: 'new' },
    { type: 'relabel', id: ID, workspace_id: 'w1', label: 'new' },
  ], expiryContext(h.cli));
  assert.deepEqual(expired.results, []);
  assert.deepEqual(h.calls, []);
});

test('a launch waiting behind another launch rechecks its deadline immediately before starting', async () => {
  let now = 999;
  const h = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p1' } };
    if (c === 'agent list') { now = 1000; return { agents: [{ pane_id: 'w1:p1', agent: 'claude' }] }; }
  });
  const out = await applyActions([{ ...launchCio, id: 'first' }, launchCio], {
    ...base, cli: h.cli, clock: () => now, desired: [{ id: 'first' }, { id: ID, expires_at: expiryAt }],
  });
  assert.equal(h.calls.filter((c) => c.startsWith('pane run')).length, 1);
  assert.equal(out.results.length, 1);
});

test('expiry reached while a failed resume is being detected prevents its fresh-start retry', async () => {
  let now = 999;
  const h = fakeHerdr((args) => {
    const c = args.slice(0, 2).join(' ');
    if (c === 'workspace create') return { workspace: { workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p1' } };
    if (c === 'agent list') return { agents: [] };
    if (c === 'pane process-info') return SHELL;
  });
  await applyActions([{ ...launchCio, argv: ['cl', '--resume', 'S1'], resume_args: ['--resume', 'S1'] }], {
    ...base, cli: h.cli, clock: () => now, sleep: async () => { now = 1000; },
    desired: [{ id: ID, expires_at: expiryAt, session_id: 'S1' }],
  });
  assert.deepEqual(h.calls.filter((c) => c.startsWith('pane run')), ["pane run w1:p1 'cl' '--resume' 'S1'"]);
  assert.ok(!h.calls.some((c) => c.startsWith('agent rename')));
});

test('sleep persists before TERM, waits 10 seconds for the verified omp, then sends KILL and installs the screen in its pane', async () => {
  const at = new Date(10_000).toISOString();
  const agent = { id: ID, name: 'cio', kind: 'omp', cwd: '/a', enabled: true, resume: true, session_id: 'S1', created_at: new Date(0).toISOString(),
    asleep_at: at, sleep_uid: 'terminal-1', sleep_reason: 'idle 1s' };
  const action = { ...launchCio, type: 'sleep', name: 'cio', kind: 'omp', instance_id: 'w1:p1', uid: 'terminal-1', asleep_at: at };
  let now = 10_000, running = true, focused = true, policy = '1s', detached = true, jobs = false;
  const wakes = [];
  const transitions = [];
  const { cli, calls } = fakeHerdr(([noun, verb]) => {
    if (noun === 'workspace') return { workspaces: [{ workspace_id: 'w1', label: 'cio' }] };
    if (noun === 'agent') return { agents: running ? [{ pane_id: 'w1:p1', name: 'cio', agent: 'omp', agent_status: 'idle', agent_session: { value: 'S1' } }] : [] };
    if (verb === 'list') return { panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'terminal-1', cwd: '/a', focused }] };
    if (verb === 'process-info') return running ? {
      process_info: { shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ pid: 200, name: 'omp' }, { pid: 201, name: 'sh' }] },
    } : SHELL;
    if (verb === 'run') transitions.push('screen');
  });
  const ctx = {
    ...base, cli, desired: [agent], desiredPath: '/state/desired.json', configPath: '/config/node.toml',
    sleepAfter: () => policy, clock: () => now, sleep: async (ms) => { now += ms; }, persistDesired: () => transitions.push('persist'),
    recordWake: (id, asleep_at, reason) => {
      wakes.push({ id, asleep_at, reason });
      return { asleep_at, reason };
    },
    channelsDetached: () => detached,
    processTree: () => ({ pids: new Set([200]), children: jobs ? new Map([[200, [{ pid: 500, command: 'build --long' }]]]) : new Map() }),
    signal: (pid, sig) => { transitions.push([pid, sig, now]); if (sig === 'SIGKILL') running = false; },
  };
  const focusedResult = await applyActions([action], ctx);
  assert.deepEqual(focusedResult.wakeRequests, [{ agent_id: ID, asleep_at: at, reason: 'activity' }]);
  assert.deepEqual(transitions, []);
  focused = false; policy = null;
  const offResult = await applyActions([action], ctx);
  assert.deepEqual(offResult.wakeRequests, [{ agent_id: ID, asleep_at: at, reason: 'policy_changed' }]);
  assert.deepEqual(transitions, []);
  policy = '1s';
  detached = false;
  const detachFailure = await applyActions([action], ctx);
  assert.equal(detachFailure.wakeRequests[0].reason, 'policy_changed');
  assert.deepEqual(transitions, []);
  detached = true; jobs = true;
  const jobStarted = await applyActions([action], ctx);
  assert.equal(jobStarted.wakeRequests[0].reason, 'activity');
  assert.deepEqual(wakes.map((w) => w.reason), ['activity', 'policy_changed', 'policy_changed', 'activity']);
  assert.deepEqual(transitions.splice(0), ['persist']); // no TERM with a job that started after the decision
  jobs = false;
  const result = await applyActions([action], ctx);
  assert.deepEqual(transitions, ['persist', [200, 'SIGTERM', 10_000], [200, 'SIGKILL', 20_000], 'persist', 'screen']);
  assert.deepEqual(result.bindings, { [ID]: { instance_id: 'w1:p1', uid: 'terminal-1' } });
  // the screen's command line: what running screens are recognised by, and what a waking screen reads
  assert.equal(calls.find((c) => c.startsWith('pane run')),
    `pane run w1:p1 '${process.execPath}' '${require.resolve('../../sleep-screen')}' '/state/desired.json' '${ID}' '${at}' '/config/node.toml'`);
});

test('wake waits for a transient shell prompt hook after signalling the sleep screen, never signalling the hook, then relaunches omp', async () => {
  const SCREEN = require.resolve('../../sleep-screen');
  const at = new Date(10_000).toISOString();
  const agent = { id: ID, name: 'cio', kind: 'omp', cwd: '/a', enabled: true, resume: true, session_id: 'S1', asleep_at: null };
  const action = {
    type: 'wake', id: ID, name: 'cio', kind: 'omp', cwd: '/a', workspace_label: 'cio',
    instance_id: 'w1:p1', uid: 'terminal-1', argv: ['omp', '--resume=S1'], resume_args: ['--resume=S1'], env: {},
  };
  let now = 10_000, stage = 'screen', promptPolls = 0;
  const signals = [];
  const { cli, calls } = fakeHerdr(([noun, verb, ...rest]) => {
    if (noun === 'workspace') return { workspaces: [{ workspace_id: 'w1', label: 'cio' }] };
    if (noun === 'pane' && verb === 'list') return { panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'terminal-1', cwd: '/a', agent: 'omp', agent_status: 'done' }] };
    if (noun === 'agent' && verb === 'list') return { agents: [{ pane_id: 'w1:p1', name: 'cio', agent: 'omp', agent_status: 'done', agent_session: { value: 'S1' } }] };
    if (noun === 'pane' && verb === 'run') { stage = 'omp'; return {}; }
    if (noun === 'pane' && verb === 'process-info') {
      if (stage === 'screen') {
        return { process_info: { shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'node', argv: ['node', SCREEN, '/state/desired.json', ID, at, '/config/node.toml'] }] } };
      }
      if (stage === 'prompt_hook') {
        promptPolls += 1;
        if (promptPolls >= 2) { stage = 'shell'; return SHELL; }
        return { process_info: { shell_pid: 100, foreground_process_group_id: 350, foreground_processes: [{ pid: 350, name: 'starship', argv: ['starship', 'prompt'] }] } };
      }
      if (stage === 'shell') return SHELL;
      return { process_info: { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [{ pid: 400, name: 'omp', argv: ['omp', '--resume=S1'] }] } };
    }
  });
  const result = await applyActions([action], {
    ...base, cli, desired: [agent], getAgent: () => agent, desiredPath: '/state/desired.json', configPath: '/config/node.toml',
    clock: () => now, sleep: async (ms) => { now += ms; },
    signal: (pid, sig) => { signals.push([pid, sig]); stage = 'prompt_hook'; },
  });
  assert.deepEqual(signals, [[300, 'SIGTERM']]);
  assert.ok(calls.includes("pane run w1:p1 'omp' '--resume=S1'"));
  assert.equal(result.results[0].type, 'resumed');
  assert.equal(result.bindings[ID].instance_id, 'w1:p1');
});

test('wake does not signal or duplicate an omp process that already took over from the sleep screen', async () => {
  const SCREEN = require.resolve('../../sleep-screen');
  const at = new Date(10_000).toISOString();
  const agent = { id: ID, name: 'cio', kind: 'omp', cwd: '/a', enabled: true, resume: true, session_id: 'S1', asleep_at: null };
  const action = {
    type: 'wake', id: ID, name: 'cio', kind: 'omp', cwd: '/a', workspace_label: 'cio',
    instance_id: 'w1:p1', uid: 'terminal-1', argv: ['omp', '--resume=S1'], resume_args: ['--resume=S1'], env: {},
  };
  let now = 10_000, execd = false;
  const signals = [];
  const { cli, calls } = fakeHerdr(([noun, verb]) => {
    if (noun === 'workspace') return { workspaces: [{ workspace_id: 'w1', label: 'cio' }] };
    if (noun === 'pane' && verb === 'list') return { panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'terminal-1', cwd: '/a' }] };
    if (noun === 'agent' && verb === 'list') return { agents: [] };
    if (noun === 'pane' && verb === 'process-info') {
      return execd
        ? { process_info: { shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'omp', argv: ['omp', '--resume=S1'] }] } }
        : { process_info: { shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'node', argv: ['node', SCREEN, '/state/desired.json', ID, at, '/config/node.toml'] }] } };
    }
  });
  const result = await applyActions([action], {
    ...base, cli, desired: [agent], getAgent: () => agent, desiredPath: '/state/desired.json', configPath: '/config/node.toml',
    clock: () => now, sleep: async (ms) => { now += ms; },
    signal: (pid, sig) => { signals.push([pid, sig]); execd = true; },
  });
  assert.deepEqual(signals, [[300, 'SIGTERM']]);
  assert.ok(!calls.some((c) => c.startsWith('pane run')));
  assert.deepEqual(result.results, []);
});

test('a sleep screen that exited to a bare shell with stale herdr agent status is observed as exited and relaunched in place', async () => {
  const { buildInput } = require('../../pass');
  const { reconcile } = require('../../../shared/reconcile');
  let running = false;
  const { cli, calls } = fakeHerdr(([noun, verb]) => {
    if (noun === 'workspace') return { workspaces: [{ workspace_id: 'w1', label: 'emails' }] };
    // Herdr retains stale agent_status: done even though the sleep screen exited to a bare shell.
    if (noun === 'pane' && verb === 'list') {
      return { panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 't1', cwd: '/a', agent: 'omp', agent_status: 'done', agent_session: { agent: 'omp', value: 'S1' } }] };
    }
    if (noun === 'agent' && verb === 'list') {
      return { agents: [{ pane_id: 'w1:p1', name: 'emails', agent: 'omp', agent_status: 'done', agent_session: { agent: 'omp', value: 'S1' } }] };
    }
    if (noun === 'pane' && verb === 'process-info') {
      return running
        ? { process_info: { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [{ pid: 400, name: 'omp', argv: ['omp', '--resume=S1'] }] } }
        : SHELL;
    }
    if (noun === 'pane' && verb === 'run') { running = true; return {}; }
  });
  const snapshot = await observe(cli, {}, { tree: () => ({ pids: new Set([100]), children: new Map() }) });
  assert.equal(snapshot.instances[0].kind, null);
  assert.equal(snapshot.instances[0].status, null);

  const desiredFrame = {
    revision: 1,
    agents: [{ id: ID, space_slug: 'work', name: 'emails', kind: 'omp', profile: 'omp', cwd: '/a', workspace_label: 'emails', session_id: 'S1', resume: true, enabled: true, asleep_at: null }],
    bindings: { [ID]: { instance_id: 'w1:p1', uid: 't1' } },
  };
  const cfg = { accepted_spaces: ['work'], profiles: { omp: { argv: ['omp'], env: {} } } };
  const input = buildInput(desiredFrame, cfg, snapshot.instances, desiredFrame.bindings, { now: 10_000 });
  assert.equal(input.observed[0].status, 'exited');

  const holdPlan = reconcile(input.desired, input.observed, input.bindings, { now: 10_000 });
  assert.deepEqual(holdPlan.actions, [{ type: 'hold', id: ID }]);

  const launchPlan = reconcile(input.desired, input.observed, input.bindings, { now: 30_000, backoff: { [ID]: { until: 30_000, fails: 0, held: true } } });
  assert.equal(launchPlan.actions[0].type, 'launch');

  const out = await applyActions(launchPlan.actions, {
    ...base, cli, observed: snapshot.instances, workspaces: snapshot.workspaces,
    desired: input.desired, bindings: input.bindings,
  });
  assert.ok(calls.includes("pane run w1:p1 'omp' '--resume=S1'"));
  assert.equal(out.results[0].type, 'resumed');
  assert.equal(out.bindings[ID].instance_id, 'w1:p1');
});

test('launch into a pane with stale herdr agent status ignores stale agent list while the shell is still free, retrying fresh on immediate resume exit', async () => {
  let runs = 0;
  const { cli, calls } = fakeHerdr(([noun, verb]) => {
    if (noun === 'pane' && verb === 'run') { runs += 1; return {}; }
    if (noun === 'agent' && verb === 'list') {
      // Stale herdr entry is present on every poll, even after the first resume exits back to a shell.
      return { agents: [{ pane_id: 'w1:p1', name: 'cio', agent: 'omp', agent_status: 'done', agent_session: { agent: 'omp', value: 'NEW' } }] };
    }
    if (noun === 'pane' && verb === 'process-info') {
      return runs < 2 ? SHELL : { process_info: { shell_pid: 100, foreground_process_group_id: 400, foreground_processes: [{ pid: 400, name: 'omp' }] } };
    }
  });
  const out = await applyActions([{ ...launchCio, kind: 'omp', argv: ['omp', '--resume=OLD'], resume_args: ['--resume=OLD'] }], {
    ...base, cli,
    workspaces: [{ workspace_id: 'w1', label: 'cio' }],
    observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: null }],
    desired: [{ id: ID, session_id: 'OLD' }],
  });
  assert.deepEqual(calls.filter((c) => c.startsWith('pane run')), ["pane run w1:p1 'omp' '--resume=OLD'", "pane run w1:p1 'omp'"]);
  assert.equal(out.results[0].type, 'launched');
  assert.equal(out.results[0].detail.resume_failed, 'OLD');
});

test('launch into a stale pane never accepts prompt hooks or missing process-info as resumed, and preserves backoff pane_id on probe errors', async () => {
  const starship = { process_info: { shell_pid: 100, foreground_process_group_id: 350, foreground_processes: [{ pid: 350, name: 'starship', argv: ['starship', 'prompt'] }] } };
  for (const [label, probeReply] of [['starship', () => starship], ['missing process-info', () => ({})]]) {
    let ran = false;
    const { cli } = fakeHerdr(([noun, verb]) => {
      if (noun === 'pane' && verb === 'run') { ran = true; return {}; }
      if (noun === 'agent' && verb === 'list') {
        return { agents: [{ pane_id: 'w1:p1', name: 'cio', agent: 'omp', agent_status: 'done', agent_session: { agent: 'omp', value: 'STALE' } }] };
      }
      if (noun === 'pane' && verb === 'process-info') return ran ? probeReply() : SHELL;
    });
    const out = await applyActions([{ ...launchCio, kind: 'omp', argv: ['omp', '--resume=OLD'], resume_args: ['--resume=OLD'] }], {
      ...base, cli, waitMs: 0,
      workspaces: [{ workspace_id: 'w1', label: 'cio' }],
      observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: null }],
      desired: [{ id: ID, session_id: 'OLD' }],
    });
    assert.equal(out.results[0].type, 'launch_failed', label);
    assert.equal(out.backoff[ID].instance_id, 'w1:p1', label);
    assert.deepEqual(out.sessions, [], label);
  }

  // If agent list throws after pane run already executed, preserve pane_id in backoff so retries do not pile up copies.
  let ran = false;
  const { cli } = fakeHerdr(([noun, verb]) => {
    if (noun === 'pane' && verb === 'run') { ran = true; return {}; }
    if (noun === 'pane' && verb === 'process-info') return SHELL;
    if (noun === 'agent' && verb === 'list') {
      if (ran) throw new Error('herdr agent list: socket closed');
      return { agents: [] };
    }
  });
  const errOut = await applyActions([{ ...launchCio, kind: 'omp', argv: ['omp'], resume_args: [] }], {
    ...base, cli,
    workspaces: [{ workspace_id: 'w1', label: 'cio' }],
    observed: [{ id: 'w1:p1', workspace_id: 'w1', cwd: '/a', kind: null }],
  });
  assert.equal(errOut.results[0].type, 'launch_failed');
  assert.equal(errOut.backoff[ID].instance_id, 'w1:p1');

  // A failed resume in a fresh workspace that leaves behind a stale agent list entry must re-check stale on
  // fresh fallback so a prompt hook (starship) cannot falsely report launch success with the old session.
  let fallbackRuns = 0;
  const fallback = fakeHerdr(([noun, verb]) => {
    if (noun === 'workspace' && verb === 'create') return { workspace: { workspace_id: 'w7' }, root_pane: { pane_id: 'w7:p1' } };
    if (noun === 'pane' && verb === 'run') { fallbackRuns += 1; return {}; }
    if (noun === 'agent' && verb === 'list') {
      return { agents: fallbackRuns >= 1 ? [{ pane_id: 'w7:p1', agent: 'omp', agent_session: { agent: 'omp', value: 'OLD' } }] : [] };
    }
    if (noun === 'pane' && verb === 'process-info') return fallbackRuns === 1 ? SHELL : starship;
  });
  const fbOut = await applyActions([{ ...launchCio, kind: 'omp', argv: ['omp', '--resume=OLD'], resume_args: ['--resume=OLD'] }], {
    ...base, cli: fallback.cli, waitMs: 3_000, pollMs: 3_000,
    desired: [{ id: ID, session_id: 'OLD' }],
  });
  assert.equal(fallbackRuns, 2);
  assert.equal(fbOut.results[0].type, 'launch_failed');
  assert.equal(fbOut.backoff[ID].instance_id, 'w7:p1');
});
