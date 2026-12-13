const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSpaces } = require('./index');
const { openDb } = require('./db');
const { createModel } = require('./model');
const { resolvePrincipal } = require('./auth');
const { connect } = require('../node/link');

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
  assert.equal(fs.statSync(env.ROSTR_DB).mode & 0o077, 0, 'the database is readable by its owner only');
});

test('init without a space, and serve with a retention that is not a number of days, exit 2 naming the setting', () => {
  const env = { ...process.env, ROSTR_DB: tmpDb() };
  delete env.ROSTR_SPACES;
  const init = spawnSync(process.execPath, [INDEX, 'init', '--owner', 'alice'], { env, encoding: 'utf8' });
  assert.equal(init.status, 2);
  assert.match(init.stderr, /ROSTR_SPACES/);
  assert.equal(fs.existsSync(env.ROSTR_DB), false);
  const serve = spawnSync(process.execPath, [INDEX], { env: { ...env, ROSTR_EVENT_RETENTION_DAYS: '90d' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(serve.status, 2);
  assert.match(serve.stderr, /ROSTR_EVENT_RETENTION_DAYS/);
});

// Starts `serve`; resolves the ports from its log lines (`main`, and `tailscale` when that listener is on).
async function serve(env) {
  const child = spawn(process.execPath, [INDEX], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ...env } });
  const ports = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const main = /rostr listening on :(\d+)/.exec(out);
      const tailscale = /rostr listening for tailscale serve on 127\.0\.0\.1:(\d+)/.exec(out);
      if (main && (tailscale || !env.ROSTR_TAILSCALE_PORT)) resolve({ main: Number(main[1]), tailscale: tailscale && Number(tailscale[1]) });
    });
    child.on('exit', (code) => reject(new Error(`exited ${code}`)));
  });
  return { child, ports };
}

test('serve logs rostr listening on :<port> and answers /health', async () => {
  const { child, ports } = await serve({ ROSTR_DB: tmpDb() });
  try {
    const res = await fetch(`http://127.0.0.1:${ports.main}/health`);
    assert.deepEqual(await res.json(), { status: 'ok', issues: [] });
  } finally {
    child.kill('SIGTERM');
  }
});

test('the Tailscale sign-in listener identifies people but refuses the node link with a main-URL hint', { timeout: 5000 }, async (t) => {
  const dbPath = tmpDb();
  const db = openDb(dbPath);
  const model = createModel(db);
  const boot = model.init({ owner: 'alice', spaces: [{ slug: 'personal', name: 'Personal' }] });
  const alice = resolvePrincipal({ headers: { authorization: `Bearer ${boot.token}` } }, db);
  model.linkTailscale(alice, boot.principal_id, { login: 'alice@example.net' });
  const { token } = model.createNode(alice, { name: 'workstation' });
  db.close();
  // HOST opens the main port to the network; the listener that trusts the header stays on loopback.
  const { child, ports } = await serve({ ROSTR_DB: dbPath, ROSTR_TAILSCALE_PORT: '0', HOST: '0.0.0.0' });
  t.after(() => child.kill('SIGTERM'));
  const me = (port) => fetch(`http://127.0.0.1:${port}/v1/me`, { headers: { 'tailscale-user-login': 'alice@example.net' } });
  const viaTailscale = await me(ports.tailscale);
  assert.equal(viaTailscale.status, 200);
  assert.equal((await viaTailscale.json()).principal.id, boot.principal_id);
  assert.equal((await me(ports.main)).status, 401);
  const fatal = await new Promise((resolve) => {
    const link = connect({ url: `ws://127.0.0.1:${ports.tailscale}/v1/node`, token, onFatal: resolve });
    t.after(() => link.close());
  });
  assert.match(fatal.message, /HTTP 403.*use the main rostr server URL.*not the Tailscale sign-in URL/);
});
