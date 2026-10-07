const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
process.env.HOME = home;
for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'ROSTR_NODE_CONFIG']) delete process.env[v];
const { enroll } = require('./enroll');
const { loadConfig } = require('./config');

test('missing config: written from the template, token 0600 at the default token_file', () => {
  const file = path.join(home, '.config/rostr/node.toml');
  const r = enroll({ server: 'https://rostr.example.net/', nodeId: 'n-1', token: 'rostr_secret', file });
  assert.equal(r.tokenFile, path.join(home, '.config/rostr/node.token'));
  assert.equal(fs.readFileSync(r.tokenFile, 'utf8'), 'rostr_secret\n');
  assert.equal(fs.statSync(r.tokenFile).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^server = "https:\/\/rostr\.example\.net"$/m);
  assert.match(text, /^node_id = "n-1"$/m);
  assert.equal(loadConfig(file).node_id, 'n-1'); // the template is a valid config
});

test("--session: node.<session>.toml with herdr_session and its own token; the default node's files are left alone", () => {
  const dir = path.join(home, '.config/rostr');
  const before = ['node.toml', 'node.token'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')); // from the test above
  const r = enroll({ server: 'https://rostr.example.net', nodeId: 'n-w2', token: 'rostr_w2', session: 'work2' });
  assert.deepEqual([r.file, r.tokenFile], [path.join(dir, 'node.work2.toml'), path.join(dir, 'node.work2.token')]);
  assert.equal(fs.readFileSync(r.tokenFile, 'utf8'), 'rostr_w2\n');
  const c = loadConfig(r.file, 'work2');
  assert.deepEqual([c.node_id, c.herdr_session, c.token_file], ['n-w2', 'work2', r.tokenFile]);
  assert.deepEqual(['node.toml', 'node.token'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), before);
  // enrolling again (a new node id) into an existing session file keeps its edits and its session
  fs.appendFileSync(r.file, '\n[profiles.cl]\nargv = ["cl"]\n');
  enroll({ server: 'https://rostr.example.net', nodeId: 'n-w2b', token: 'rostr_w2b', session: 'work2' });
  assert.deepEqual(Object.keys(loadConfig(r.file, 'work2').profiles), ['cl']);
  assert.equal(loadConfig(r.file, 'work2').node_id, 'n-w2b');
});

test('existing config: only server and node_id change; comments, profiles and token_file stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-'));
  const file = path.join(dir, 'node.toml');
  const tokenFile = path.join(dir, 'secret/node.token');
  fs.writeFileSync(file, `# mine\nserver = "http://old"\ntoken_file = "${tokenFile}"\naccepted_spaces = ["personal"]\n\n[profiles.cl]\nargv = ["cl"]\n`);
  enroll({ server: 'http://127.0.0.1:8791', nodeId: 'n-2', token: 'rostr_x', file });
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^# mine$/m);
  assert.equal(text.match(/^server = /gm).length, 1);
  const c = loadConfig(file);
  assert.equal(c.server, 'http://127.0.0.1:8791');
  assert.equal(c.node_id, 'n-2');
  assert.deepEqual(c.profiles.cl.argv, ['cl']);
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'rostr_x\n');
});

test('rejects a bad server URL or token before writing anything', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-')), 'node.toml');
  assert.throws(() => enroll({ server: 'not a url', nodeId: 'n', token: 'rostr_x', file }), /Invalid URL/);
  assert.throws(() => enroll({ server: 'http://x', nodeId: 'n', token: 'abc', file }), /token must start with rostr_/);
  assert.ok(!fs.existsSync(file));
});
