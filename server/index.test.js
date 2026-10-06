const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSpaces } = require('./index');

const INDEX = path.join(__dirname, 'index.js');
const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-index-')), 'rostr.db');

test('parseSpaces', () => {
  assert.deepEqual(parseSpaces('personal:Personal, work:Work,club'),
    [{ slug: 'personal', name: 'Personal' }, { slug: 'work', name: 'Work' }, { slug: 'club', name: 'club' }]);
  assert.deepEqual(parseSpaces(''), []);
});

test('init prints one JSON line; a second init exits 1 with already initialised', () => {
  const env = { ...process.env, ROSTR_DB: tmpDb(), ROSTR_SPACES: 'personal:Personal,work:Work' };
  const first = spawnSync(process.execPath, [INDEX, 'init', '--owner', 'alice'], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.match(out.principal_id, /^[0-9a-f-]{36}$/);
  assert.match(out.token, /^rostr_[a-z2-7]{52}$/);
  assert.deepEqual(Object.keys(out.spaces), ['personal', 'work']);
  const second = spawnSync(process.execPath, [INDEX, 'init', '--owner', 'alice'], { env, encoding: 'utf8' });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already initialised/);
  assert.equal(spawnSync(process.execPath, [INDEX, 'init'], { env, encoding: 'utf8' }).status, 2);
});

test('serve logs rostr listening on :<port> and answers /health', async () => {
  const child = spawn(process.execPath, [INDEX], { env: { ...process.env, ROSTR_DB: tmpDb(), PORT: '0', HOST: '127.0.0.1' } });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (d) => { out += d; const m = /rostr listening on :(\d+)/.exec(out); if (m) resolve(Number(m[1])); });
      child.on('exit', (code) => reject(new Error(`exited ${code}`)));
    });
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.deepEqual(await res.json(), { status: 'ok', issues: [] });
  } finally {
    child.kill('SIGTERM');
  }
});
