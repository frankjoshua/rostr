const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

test('readFile: null instead of throwing; sleep blocks for about the given time; env and now', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-sys-'));
  const file = path.join(dir, 'x');
  assert.equal(sys.readFile(file), null);
  fs.writeFileSync(file, '123\n');
  assert.equal(sys.readFile(file), '123\n');
  const t0 = Date.now();
  sys.sleep(50);
  assert.ok(Date.now() - t0 >= 45);
  assert.equal(sys.env, process.env);
  assert.ok(Math.abs(sys.now() - Date.now()) < 1000);
});
