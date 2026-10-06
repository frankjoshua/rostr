const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
process.env.HOME = home;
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
