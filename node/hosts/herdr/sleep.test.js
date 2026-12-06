'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { herdrSleep, ompProcess, screenProcess } = require('./sleep');
const { markAsleep, SCREEN, SCREEN_TITLE } = require('../../sleep-state');

const ID = '0192f1c4-5a6b-7c8d-9e0f-00000000a3f9';

test('screens: pane titles corroborated by one process snapshot, without pane probes', () => {
  const desiredPath = '/state with spaces/desired.json';
  const at = new Date(0).toISOString();
  const pane = (pid) => ({ id: `w1:p${pid}`, uid: `t${pid}`, kind: 'omp' });
  const pids = [201, 202, 203, 204, 205, 206, 207, 207];
  const snapshotOf = (panes, titlePids) => ({ instances: panes, titles: new Map(panes.map((p, i) => [p.id, `${SCREEN_TITLE}${titlePids[i]}`])) });
  // pane 207 exists once (ids are unique) and a second pane claims the same pid in its title
  const panes = [...pids.slice(0, -1).map(pane), { id: 'w1:p208', uid: 't208', kind: 'omp' }];
  const desired = { agents: panes.slice(0, -1).map((p, i) => ({ id: `agent-${i}`, asleep_at: at, sleep_uid: p.uid })) };
  // a screen started before hosts also carries its herdr session; one started now ends at the config file
  const cmd = (i, generation = at, tail = ' default') => `${process.execPath} ${SCREEN} ${desiredPath} agent-${i} ${generation} /state/config${tail}`;
  let probes = 0;
  const sleeping = (ps) => herdrSleep({ cli: () => { throw new Error('no pane is probed'); }, settings: {}, desiredPath, configPath: '/state/config', ps });
  const marks = sleeping((program, args) => {
    probes++;
    assert.equal(program, 'ps');
    assert.ok(args.includes('201,202,203,204,205,206,207'));
    return [
      `201 Sl+ ${cmd(0)}`,
      // 202 disappeared; 203 was reused by a shell.
      '203 Ss+ -bash',
      `204 Sl ${cmd(3)}`,
      `205 Sl+ ${cmd(4, new Date(1000).toISOString())}`,
      `206 Sl+ ${cmd(0, at, '')}`,
      `207 Sl+ ${cmd(6)}`,
    ].join('\n');
  }).screens(snapshotOf(panes, pids));
  assert.equal(probes, 1);
  // what the host found: a screen of this node in the foreground, whichever agent and sleep it is for
  assert.deepEqual(marks, {
    'w1:p201': { agent_id: 'agent-0', asleep_at: at },
    'w1:p205': { agent_id: 'agent-4', asleep_at: new Date(1000).toISOString() },
    'w1:p206': { agent_id: 'agent-0', asleep_at: at },
  });
  // and what the engine makes of it: only agent-0's own pane, asleep since that moment, shows its screen
  markAsleep(panes, marks, {}, desired);
  assert.equal(panes[0].kind, null);
  assert.deepEqual(panes[0].asleep, { agent_id: 'agent-0', asleep_at: at });
  assert.deepEqual(panes.slice(1).map((p) => p.kind), Array(7).fill('omp'));

  // a snapshot that could not be taken proves nothing about the titled panes; processes all gone is an answer
  const one = snapshotOf([pane(201)], [201]);
  assert.deepEqual(sleeping(() => { throw new Error('process snapshot timed out'); }).screens(one), { 'w1:p201': 'unverified' });
  assert.deepEqual(sleeping(() => { throw Object.assign(new Error('no matching process'), { status: 1, stdout: '', stderr: '' }); }).screens(one), {});
  // no titled pane: nothing is run at all
  assert.deepEqual(sleeping(() => { throw new Error('not asked'); }).screens({ instances: [pane(1)], titles: new Map([['w1:p1', 'omp']]) }), {});
  // a title that is no pid, or the init process, is nobody's screen
  assert.deepEqual(sleeping(() => { throw new Error('not asked'); }).screens({ instances: [pane(1)], titles: new Map([['w1:p1', `${SCREEN_TITLE}1`], ['w1:p2', `${SCREEN_TITLE}x`]]) }), {});
});

test('only the selected foreground process, not a shell, ambiguous omp or another screen, is signalable', () => {
  const info = (...p) => ({ shell_pid: 100, foreground_process_group_id: 200, foreground_processes: p });
  const omp = { name: 'omp', pid: 200 };
  const node = { name: 'node', pid: 250, argv: ['node', SCREEN, '/state/desired.json', ID] };
  assert.equal(ompProcess(info(omp, { name: 'bash', pid: 201 })), omp);
  assert.equal(ompProcess(info(omp, { ...omp, pid: 201 })), null);
  assert.equal(ompProcess(info(omp, { name: 'omp', pid: 201, argv: ['/bin/omp', '__omp_worker_js_eval_process'] })), omp);
  assert.equal(ompProcess(info(omp, { name: 'bun', pid: 201, argv: ['bun', '/src/omp', '__omp_worker_js_eval_process'] })), omp);
  assert.equal(ompProcess({ ...info(omp), foreground_process_group_id: 100 }), null);
  assert.equal(screenProcess(info(node), '/state/desired.json', ID), node);
  assert.equal(screenProcess(info(node), '/another/state/desired.json', ID), null);
  assert.equal(screenProcess(info({ ...node, argv: ['omp'] }), '/state/desired.json', ID), null);
});

test('quiet: the panes whose foreground job is one verified omp with no job of its own; none when the process tree cannot be read', () => {
  const infos = {
    'w1:p1': { shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ name: 'omp', pid: 200 }] },
    'w1:p2': { shell_pid: 101, foreground_process_group_id: 300, foreground_processes: [{ name: 'omp', pid: 300 }] },
    'w1:p3': { shell_pid: 102, foreground_process_group_id: 102, foreground_processes: [] }, // a shell at its prompt
  };
  const cli = (args) => {
    assert.deepEqual(args.slice(0, 3), ['pane', 'process-info', '--pane']);
    if (!infos[args[3]]) throw new Error('pane_not_found');
    return { process_info: infos[args[3]] };
  };
  // pid 300 has a child of its own (a background command); the tree is node/sleep-activity.js processTree's
  const tree = () => ({ pids: new Set([100, 101, 200, 300, 301]), children: new Map([[100, [{ pid: 200, command: 'omp' }]], [101, [{ pid: 300, command: 'omp' }]], [300, [{ pid: 301, command: 'sleep 600' }]]]) });
  const q = (t) => herdrSleep({ cli, settings: {}, desiredPath: '/s/desired.json', configPath: '/c', tree: t }).quiet(['w1:p1', 'w1:p2', 'w1:p3', 'w1:p9']);
  assert.deepEqual(q(tree), ['w1:p1']);
  assert.deepEqual(q(() => null), []);
});
