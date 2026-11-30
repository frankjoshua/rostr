'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWakeInput, wakePath } = require('./sleep-screen');
const { readInputWakes, ompProcess, screenProcess, SCREEN } = require('./sleep-state');

const ID = '0192f1c4-5a6b-7c8d-9e0f-00000000a3f9';

test('one Enter wakes with no message; bracketed multiline paste waits for Enter and preserves its trailing line break', () => {
  const input = createWakeInput();
  assert.equal(input.push('\r'), true);
  assert.equal(input.take(), '');
  for (const chunk of ['\x1b[2', '00~--first \u2603\r', '\nsecond\n\x1b', '[201~']) assert.equal(input.push(chunk), false);
  assert.equal(input.push('\r'), true);
  assert.equal(input.take(), '--first \u2603\nsecond\n');
});

test('only the last Enter submits plain multi-line paste; backspace and control-C edit unsubmitted text', () => {
  const input = createWakeInput();
  assert.equal(input.push('scratch\r'), true);
  assert.equal(input.push('\x03one\r\ntwoo\x7f'), false);
  assert.equal(input.push('\n'), true);
  assert.equal(input.take(), 'one\ntwo');
  assert.equal(input.push('☃'.repeat(50_000) + '\r'), true);
  assert.equal(input.take(), null);
  assert.equal(input.push('short\n'), true);
  assert.equal(input.take(), 'short');
});

test('a durable wake survives another read and is dropped after its sleep generation clears', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-wake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const desired = path.join(dir, 'desired.json');
  const at = new Date(0).toISOString();
  const wake = { asleep_at: at, woke_at: new Date(1000).toISOString() };
  const file = wakePath(desired, ID);
  fs.writeFileSync(file, JSON.stringify(wake));
  for (let i = 0; i < 2; i++) assert.deepEqual(readInputWakes(desired, [{ id: ID, asleep_at: at }]), { [ID]: wake });
  assert.deepEqual(readInputWakes(desired, [{ id: ID, asleep_at: null }]), {});
  assert.equal(fs.existsSync(file), false);
});

test('only the selected foreground process, not a shell, ambiguous omp or another screen, is signalable', () => {
  const info = (...p) => ({ shell_pid: 100, foreground_process_group_id: 200, foreground_processes: p });
  const omp = { name: 'omp', pid: 200 };
  const node = { name: 'node', pid: 250, argv: ['node', SCREEN, '/state/desired.json', ID] };
  assert.equal(ompProcess(info(omp, { name: 'bash', pid: 201 })), omp);
  assert.equal(ompProcess(info(omp, { ...omp, pid: 201 })), null);
  assert.equal(ompProcess({ ...info(omp), foreground_process_group_id: 100 }), null);
  assert.equal(screenProcess(info(node), '/state/desired.json', ID), node);
  assert.equal(screenProcess(info(node), '/another/state/desired.json', ID), null);
  assert.equal(screenProcess(info({ ...node, argv: ['omp'] }), '/state/desired.json', ID), null);
});
