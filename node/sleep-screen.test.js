'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createWakeInput } = require('./sleep-screen');
const { readWakes, writeWake, wakePath, observeScreens, ompProcess, screenProcess, SCREEN, SCREEN_TITLE } = require('./sleep-state');

const ID = '0192f1c4-5a6b-7c8d-9e0f-00000000a3f9';

test('one Enter wakes with no message; bracketed multiline paste waits for Enter and preserves its trailing line break', () => {
  const input = createWakeInput();
  assert.equal(input.push('\r'), 'submit');
  assert.equal(input.take(), '');
  for (const chunk of ['\x1b[2', '00~--first \u2603\r', '\nsecond\n\x1b', '[201~']) assert.equal(input.push(chunk), null);
  assert.equal(input.push('\r'), 'submit');
  assert.equal(input.take(), '--first \u2603\nsecond\n');
});

test('only the last Enter submits plain multi-line paste; backspace and control-C edit unsubmitted text', () => {
  const input = createWakeInput();
  assert.equal(input.push('scratch\r'), 'submit');
  assert.equal(input.push('\x03'), 'clear');
  assert.equal(input.push('one\r\ntwoo\x7f'), null);
  assert.equal(input.push('\n'), 'submit');
  assert.equal(input.take(), 'one\ntwo');
  assert.equal(input.push('☃'.repeat(50_000) + '\r'), 'submit');
  assert.equal(input.take(), null);
  assert.equal(input.push('short\n'), 'submit');
  assert.equal(input.take(), 'short');
});

test('split terminal escapes, mouse reports and kitty keys do not enter the first message', () => {
  const input = createWakeInput();
  for (const chunk of [
    'left\x1b', '[1;', '5D\x1bO', 'A\x1b[<0;15', ';4M\x1b[M', ' !!\x1b[<0;15;4m',
    '\x1b[97:65;', '5:1u\x1b]', '2;ignored', '\x1b', '\\\x1b[31m\x1b(', 'B',
    '\x9b32m\x1bP1;ignored\x07also ignored', '\x1b', '\\\x1b]2;ignored again\x07\x1b[[', 'Aright',
  ]) assert.equal(input.push(chunk), null);
  assert.equal(input.push('\r'), 'submit');
  assert.equal(input.take(), 'leftright');
});

test('Ctrl-D requests EOF outside paste, without submitting the pending message', () => {
  const input = createWakeInput();
  assert.equal(input.push('\x1b[200~foo\x04bar\x1b[201~'), null);
  assert.equal(input.push('\n'), 'submit');
  assert.equal(input.take(), 'foobar');
  assert.equal(input.push('do not send\r'), 'submit');
  assert.equal(input.push('\x04untrusted\r'), 'eof');
  assert.equal(input.take(), 'do not send');
});

test('a screen started for a missing or disabled agent explains why instead of silently returning', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-screen-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const desired = path.join(dir, 'desired.json');
  for (const [agents, reason] of [[[], 'retired or moved'], [[{ id: ID, enabled: false }], 'disabled']]) {
    fs.writeFileSync(desired, JSON.stringify({ agents }));
    const result = spawnSync(process.execPath, [SCREEN, desired, ID, new Date(0).toISOString()], {
      encoding: 'utf8', timeout: 2_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Could not wake agent: .*${reason}`));
  }
});

test('a durable wake survives another read and is dropped after its sleep generation clears', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-wake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const desired = path.join(dir, 'desired.json');
  const at = new Date(0).toISOString();
  const wokeAt = new Date(1000).toISOString();
  const file = wakePath(desired, ID);
  for (const reason of ['policy_changed', 'activity', 'input']) {
    const wake = { asleep_at: at, woke_at: wokeAt, reason };
    assert.deepEqual(writeWake(desired, ID, at, reason, wokeAt), wake);
    for (let i = 0; i < 2; i++) assert.deepEqual(readWakes(desired, [{ id: ID, asleep_at: at }]), { [ID]: wake });
  }
  fs.writeFileSync(file, JSON.stringify({ asleep_at: at, woke_at: wokeAt }));
  assert.deepEqual(readWakes(desired, [{ id: ID, asleep_at: at }]), {
    [ID]: { asleep_at: at, woke_at: wokeAt, reason: 'input' },
  });
  assert.deepEqual(readWakes(desired, [{ id: ID, asleep_at: null }]), {});
  assert.equal(fs.existsSync(file), false);
});

test('screen observation corroborates pane titles in one process snapshot, without pane probes', () => {
  const desiredPath = '/state with spaces/desired.json';
  const at = new Date(0).toISOString();
  const pane = (pid) => ({ pane_id: `w1:p${pid}`, terminal_id: `t${pid}`, terminal_title: `${SCREEN_TITLE}${pid}`, kind: 'omp' });
  const panes = [201, 202, 203, 204, 205, 206, 207, 207].map(pane);
  const desired = { agents: panes.slice(0, -1).map((p, i) => ({
    id: `agent-${i}`, asleep_at: at, sleep_terminal_id: p.terminal_id,
  })) };
  const cmd = (i, generation = at) => `${process.execPath} ${SCREEN} ${desiredPath} agent-${i} ${generation} /state/config default`;
  let probes = 0;
  observeScreens(panes, {}, desired, desiredPath, (program, args) => {
    probes++;
    assert.equal(program, 'ps');
    assert.ok(args.includes('201,202,203,204,205,206,207'));
    return [
      `201 Sl+ ${cmd(0)}`,
      // 202 disappeared; 203 was reused by a shell.
      '203 Ss+ -bash',
      `204 Sl ${cmd(3)}`,
      `205 Sl+ ${cmd(4, new Date(1000).toISOString())}`,
      `206 Sl+ ${cmd(0)}`,
      `207 Sl+ ${cmd(6)}`,
    ].join('\n');
  });
  assert.equal(probes, 1);
  assert.equal(panes[0].kind, null);
  assert.deepEqual(panes[0].sleep_screen, { agent_id: 'agent-0', asleep_at: at });
  assert.deepEqual(panes.slice(1).map((p) => p.kind), Array(7).fill('omp'));

  const stillUnverified = pane(201);
  observeScreens([stillUnverified], {}, desired, desiredPath, () => { throw new Error('process snapshot timed out'); });
  assert.equal(stillUnverified.sleep_screen, undefined);
  assert.equal(stillUnverified.sleep_probe_failed, true);
  const gone = pane(201);
  observeScreens([gone], {}, desired, desiredPath, () => {
    throw Object.assign(new Error('no matching process'), { status: 1, stdout: '', stderr: '' });
  });
  assert.equal(gone.sleep_screen, undefined);
  assert.equal(gone.sleep_probe_failed, undefined);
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
