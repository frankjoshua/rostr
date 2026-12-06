'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createWakeInput } = require('./sleep-screen');
const { readWakes, writeWake, wakePath, markAsleep, anyAsleep, SCREEN } = require('./sleep-state');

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

test('markAsleep: a screen the host found counts for an agent asleep since that moment, in the instance it is bound to', () => {
  const at = new Date(0).toISOString(), later = new Date(1000).toISOString();
  const inst = (n) => ({ id: `i${n}`, uid: `u${n}`, kind: 'omp', name: 'worker', status: 'idle', session_id: '/s.jsonl' });
  const asleep = { kind: null, name: null, status: 'asleep', session_id: null };
  const run = (marks, agents, bindings = {}, serverBindings = {}) => {
    const instances = [inst(1), inst(2)];
    markAsleep(instances, marks, bindings, { agents, bindings: serverBindings });
    return instances;
  };
  const mark = { agent_id: ID, asleep_at: at };
  // bound by uid: the local binding, else the server's, else the sleeping agent's own sleep_uid
  for (const [bindings, server, agent] of [
    [{ [ID]: { instance_id: 'i1', uid: 'u1' } }, {}, {}],
    [{}, { [ID]: { instance_id: 'i1', uid: 'u1' } }, {}],
    [{}, {}, { sleep_uid: 'u1' }],
    [{ [ID]: { instance_id: 'i1' } }, {}, {}], // a binding without a uid goes by the instance id
  ]) {
    const [one, two] = run({ i1: mark }, [{ id: ID, asleep_at: at, ...agent }], bindings, server);
    assert.deepEqual(one, { id: 'i1', uid: one.uid, ...asleep, asleep: { agent_id: ID, asleep_at: at } });
    assert.equal(two.kind, 'omp');
  }
  // a screen of another sleep, in another instance than the bound one, of an agent not of this node or awake: no agent's screen
  assert.equal(run({ i1: { agent_id: ID, asleep_at: later } }, [{ id: ID, asleep_at: at, sleep_uid: 'u1' }])[0].kind, 'omp');
  assert.equal(run({ i2: mark }, [{ id: ID, asleep_at: at, sleep_uid: 'u1' }])[1].kind, 'omp');
  assert.equal(run({ i1: mark }, [{ id: 'another', asleep_at: at, sleep_uid: 'u1' }])[0].kind, 'omp');
  assert.equal(run({ i1: mark }, [{ id: ID, asleep_at: null, sleep_uid: 'u1' }])[0].kind, 'omp');
  // woken and not yet out of its screen: still the screen, whatever sleep it was started for
  assert.equal(run({ i1: mark }, [{ id: ID, asleep_at: null, last_wake_at: later }], { [ID]: { instance_id: 'i1', uid: 'u1' } })[0].status, 'asleep');
  // what runs there could not be proven this pass
  const [unproven] = run({ i1: 'unverified' }, [{ id: ID, asleep_at: at, sleep_uid: 'u1' }]);
  assert.deepEqual([unproven.kind, unproven.unverified, unproven.asleep], ['omp', true, undefined]);
});

test('anyAsleep: hosts are asked for screens only while an agent is asleep or was just woken', () => {
  assert.equal(anyAsleep({ agents: [{ id: ID, asleep_at: null }, { id: 'b' }] }), false);
  assert.equal(anyAsleep({ agents: [{ id: ID, asleep_at: new Date(0).toISOString() }] }), true);
  assert.equal(anyAsleep({ agents: [{ id: ID, asleep_at: null, last_wake_at: new Date(0).toISOString() }] }), true);
});
