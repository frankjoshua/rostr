const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sys = require('./sys');

test('run: status and output; never throws (missing binary, timeout)', () => {
  assert.deepEqual(sys.run(['sh', '-c', 'echo out; echo err >&2; exit 3']), { status: 3, stdout: 'out\n', stderr: 'err\n' });
  assert.equal(sys.run(['sh', '-c', 'echo "$X"'], { env: { ...process.env, X: 'y' } }).stdout, 'y\n');
  const missing = sys.run(['/nonexistent/bridge', 'attach', 'w1:p1']);
  assert.equal(missing.status, null);
  assert.match(missing.stderr, /^\/nonexistent\/bridge: ENOENT$/);
  const slow = sys.run(['sleep', '5'], { timeout: 100 });
  assert.equal(slow.status, null);
  assert.match(slow.stderr, /ETIMEDOUT/);
});

test('readFile/writeFile/exists: null or false instead of throwing; env and now', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-sys-'));
  const mark = path.join(dir, 'w1_p1');
  assert.equal(sys.readFile(mark), null);
  assert.equal(sys.exists(mark), false);
  assert.equal(sys.writeFile(mark, '123\n'), true);
  assert.equal(sys.readFile(mark), '123\n');
  assert.equal(sys.exists(mark), true);
  assert.equal(sys.writeFile(path.join(dir, 'no/such/dir/x'), ''), false);
  assert.equal(sys.env, process.env);
  assert.ok(Math.abs(sys.now() - Date.now()) < 1000);
});

test('pidAlive and cmdline: live, dead and nonsense pids', { skip: process.platform !== 'linux' && '/proc is Linux-only' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'herdr-buzz', 'w1:p1']);
  await new Promise((r) => child.on('spawn', r));
  assert.equal(sys.pidAlive(child.pid), true);
  assert.ok(sys.cmdline(child.pid).endsWith(' herdr-buzz w1:p1 '), 'every argv word followed by a space');
  child.kill();
  await new Promise((r) => child.on('exit', r));
  assert.equal(sys.pidAlive(child.pid), false);
  assert.equal(sys.cmdline(child.pid), null);
  for (const pid of [0, -1, NaN, 1.5, undefined, '1']) assert.equal(sys.pidAlive(pid), false);
  assert.equal(sys.cmdline(0), null);
});
