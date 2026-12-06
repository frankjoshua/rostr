const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { useStateDir, stateDir, readJson, writeJson, startedAt, liveLoop, lockLoop } = require('./state');

delete process.env.ROSTR_NODE_STATE;

test('state dir: set once by the node, ROSTR_NODE_STATE before that; unset is an error, not a guess', () => {
  assert.throws(() => stateDir(), /state directory is not set/);
  process.env.ROSTR_NODE_STATE = '/b';
  assert.equal(stateDir(), '/b');
  useStateDir('/a');
  assert.equal(stateDir(), '/a');
  useStateDir(null);
  delete process.env.ROSTR_NODE_STATE;
});

test('writeJson/readJson round-trip; missing → fallback; corrupt → .corrupt + fallback', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-')), 'nested');
  process.env.ROSTR_NODE_STATE = dir;
  writeJson('bindings.json', { a: { instance_id: 'w1:p1' } });
  assert.deepEqual(readJson('bindings.json', null), { a: { instance_id: 'w1:p1' } });
  assert.ok(!fs.existsSync(path.join(dir, 'bindings.json.tmp')));
  assert.deepEqual(readJson('desired.json', { revision: 0 }), { revision: 0 });
  fs.writeFileSync(path.join(dir, 'backoff.json'), '{not json');
  assert.deepEqual(readJson('backoff.json', {}), {});
  assert.ok(fs.existsSync(path.join(dir, 'backoff.json.corrupt')));
  assert.ok(!fs.existsSync(path.join(dir, 'backoff.json')));
  delete process.env.ROSTR_NODE_STATE;
});

test('writeJson compact: one line, the same value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-'));
  process.env.ROSTR_NODE_STATE = dir;
  const value = { a: { b: [1, 2] }, c: 'x' };
  writeJson('usage.json', value, { compact: true });
  assert.equal(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'), '{"a":{"b":[1,2]},"c":"x"}');
  assert.deepEqual(readJson('usage.json', null), value);
  writeJson('usage.json', value);
  assert.match(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'), /\n/); // indented unless asked
  delete process.env.ROSTR_NODE_STATE;
});

// A process that lives until killed, as a loop does.
function standIn() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  return { pid: child.pid, stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }) };
}
const CONFIG = '/home/alice/.config/rostr/node.toml';

test('startedAt: the same answer for a live process every time, another for another process, null for none', async () => {
  const a = standIn(), b = standIn();
  assert.ok(startedAt(a.pid));
  assert.equal(startedAt(a.pid), startedAt(a.pid));
  assert.equal(startedAt(process.pid), startedAt(process.pid));
  assert.notEqual(`${a.pid} ${startedAt(a.pid)}`, `${b.pid} ${startedAt(b.pid)}`);
  await a.stop(); await b.stop();
  assert.equal(startedAt(a.pid), null);
});

test('liveLoop: only the live process that wrote loop.pid counts', async () => {
  process.env.ROSTR_NODE_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-'));
  assert.equal(liveLoop(), null); // no loop.pid
  const mine = standIn();
  const info = { pid: mine.pid, config: CONFIG, started: startedAt(mine.pid), since: 'x' };
  writeJson('loop.pid', info);
  assert.deepEqual(liveLoop(), info);
  // a stale loop.pid whose pid now belongs to another process (an unrelated one, another node's loop): not this loop
  writeJson('loop.pid', { ...info, pid: process.pid });
  assert.equal(liveLoop(), null);
  writeJson('loop.pid', { ...info, started: 'another time' });
  assert.equal(liveLoop(), null);
  writeJson('loop.pid', { pid: mine.pid, config: CONFIG, since: 'x' }); // written by something that is not this client
  assert.equal(liveLoop(), null);
  writeJson('loop.pid', info);
  await mine.stop();
  assert.equal(liveLoop(), null); // dead
  delete process.env.ROSTR_NODE_STATE;
});

test('lockLoop: one loop per node; a lock whose loop is dead, or whose pid is another process now, is taken over', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-state-')), 'nested');
  process.env.ROSTR_NODE_STATE = dir;
  const held = () => readJson('loop.pid', null);
  const takenOver = () => {
    const info = lockLoop(CONFIG);
    assert.deepEqual([info.pid, info.config, info.started], [process.pid, CONFIG, startedAt(process.pid)]);
    assert.deepEqual(held(), info);
  };
  takenOver(); // no lock yet
  takenOver(); // a lock naming this very process is not another loop's (a pid reused after a crash)
  const running = standIn();
  writeJson('loop.pid', { pid: running.pid, config: CONFIG, started: startedAt(running.pid), since: 'x' });
  assert.throws(() => lockLoop(CONFIG), { message: `a loop is already running (pid ${running.pid}, ${CONFIG})` });
  assert.equal(held().pid, running.pid);
  const stale = held();
  await running.stop();
  takenOver(); // its loop is dead
  const stranger = standIn();
  writeJson('loop.pid', { ...stale, pid: stranger.pid });
  takenOver(); // the pid is another process now
  await stranger.stop();
  delete process.env.ROSTR_NODE_STATE;
});
