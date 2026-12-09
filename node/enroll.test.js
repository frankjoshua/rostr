const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
process.env.HOME = home;
for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'ROSTR_NODE_CONFIG']) delete process.env[v];
const { enroll } = require('./enroll');
const { loadConfig } = require('./config');

test('rostr-node help flags print usage at the top level and after each subcommand', () => {
  const bin = path.join(__dirname, '../bin/rostr-node');
  for (const flag of ['--help', '-h']) {
    for (const command of [[], ['enroll'], ['run'], ['login']]) {
      const r = spawnSync(process.execPath, [bin, ...command, flag], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^usage: rostr-node enroll/);
      assert.equal(r.stderr, '');
    }
  }
});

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

test('a new config is private: its directory 0700, node.toml 0600 (it holds profile environment); an existing file keeps its mode', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-')), 'rostr');
  const file = path.join(dir, 'node.toml');
  const old = process.umask(0o022);
  try {
    enroll({ server: 'https://rostr.example.net', nodeId: 'n-1', token: 'rostr_secret', file });
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o640); // the owner's choice
    enroll({ server: 'https://rostr.example.net', nodeId: 'n-2', token: 'rostr_secret', file });
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  } finally { process.umask(old); }
});

test('a config that is not valid TOML is refused by name, before anything is written', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-')), 'node.toml');
  fs.writeFileSync(file, 'accepted_spaces = [\n');
  assert.throws(() => enroll({ server: 'https://rostr.example.net', nodeId: 'n-1', token: 'rostr_x', file }), (e) => e.message.startsWith(`${file}: `));
  assert.equal(fs.readFileSync(file, 'utf8'), 'accepted_spaces = [\n');
});

test('rostr-node enroll reads the token from standard input when it is "-" or left out, so it is on no command line', () => {
  const bin = path.join(__dirname, '../bin/rostr-node');
  for (const [n, tail] of [['a', ['-']], ['b', []], ['c', ['--session', 'work2']]]) {
    const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
    const r = spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', `n-${n}`, ...tail],
      { input: `rostr_stdin_${n}\n`, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cliHome } });
    assert.equal(r.status, 0, r.stderr);
    const token = n === 'c' ? 'node.work2.token' : 'node.token';
    assert.equal(fs.readFileSync(path.join(cliHome, '.config/rostr', token), 'utf8'), `rostr_stdin_${n}\n`);
  }
  // a token that arrives after this program is up (the writer of the pipe started more slowly) is waited for
  const slowHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
  const slow = spawnSync('sh', ['-c', `(sleep 0.4; printf 'rostr_slow\\n') | '${process.execPath}' '${bin}' enroll https://rostr.example.net n-slow`],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: slowHome } });
  assert.equal(slow.status, 0, slow.stderr);
  assert.equal(fs.readFileSync(path.join(slowHome, '.config/rostr/node.token'), 'utf8'), 'rostr_slow\n');
  const none = spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', 'n-1'], { input: '', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /token must start with rostr_/);
  const arg = spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', 'n-9', 'rostr_arg'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-')) } });
  assert.equal(arg.status, 0, arg.stderr); // the token as an argument still works
});

test("rostr-node enroll --session: node.<session>.toml serving that herdr session, with its own token; the default node's files are left alone", () => {
  const bin = path.join(__dirname, '../bin/rostr-node');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
  const dir = path.join(cliHome, '.config/rostr');
  const run = (...args) => spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', ...args], { input: 'rostr_w2\n', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cliHome } });
  assert.equal(run('n-default').status, 0);
  const before = ['node.toml', 'node.token'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  assert.equal(run('n-w2', '--session', 'work2').status, 0);
  const file = path.join(dir, 'node.work2.toml'), tokenFile = path.join(dir, 'node.work2.token');
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'rostr_w2\n');
  const c = loadConfig(file);
  assert.deepEqual([c.node_id, c.host.type, c.host.session, c.token_file], ['n-w2', 'herdr', 'work2', tokenFile]);
  assert.equal(loadConfig(path.join(dir, 'node.toml')).host.session, 'default');
  assert.deepEqual(['node.toml', 'node.token'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), before);
  // enrolling again (a new node id) into an existing session file keeps its edits and its session
  fs.appendFileSync(file, '\n[profiles.cl]\nargv = ["cl"]\n');
  assert.equal(run('n-w2b', '--session', 'work2').status, 0);
  assert.deepEqual(Object.keys(loadConfig(file).profiles), ['cl']);
  assert.deepEqual([loadConfig(file).node_id, loadConfig(file).host.session], ['n-w2b', 'work2']);
  // a name herdr would not take is refused before anything is written, and so is naming a file as well
  const bad = run('n-x', '--session', 'a/b');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--session: /);
  assert.equal(run('n-x', '--session', 'work3', '--config', path.join(dir, 'x.toml')).status, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['node.token', 'node.toml', 'node.work2.token', 'node.work2.toml']);
});

test('--config and --host: the node of another file and system; the token goes beside the file under its name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-'));
  const file = path.join(dir, 'second.toml');
  const r = enroll({ server: 'https://rostr.example.net', nodeId: 'n-2', token: 'rostr_two', file, host: 'herdr', set: { session: 'work2' } });
  assert.deepEqual(r, { file, tokenFile: path.join(dir, 'second.token') });
  assert.match(fs.readFileSync(file, 'utf8'), /^\[host\].*\ntype = "herdr"\nsession = "work2"$/m);
  assert.throws(() => enroll({ server: 'https://rostr.example.net', nodeId: 'n-3', token: 'rostr_x', file: path.join(dir, 'third.toml'), host: 'screen' }),
    /"screen" is not a host this client knows \(herdr/);
  assert.ok(!fs.existsSync(path.join(dir, 'third.toml')));
  const bin = path.join(__dirname, '../bin/rostr-node');
  const cli = spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', 'n-4', '--config', path.join(dir, 'fourth.toml'), '--host', 'herdr'],
    { input: 'rostr_four\n', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(loadConfig(path.join(dir, 'fourth.toml')).token_file, path.join(dir, 'fourth.token'));
  assert.equal(fs.readFileSync(path.join(dir, 'fourth.token'), 'utf8'), 'rostr_four\n');
});

test('an existing config without a [host] table gets one; a [host] table already there is the owner\'s', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-'));
  const file = path.join(dir, 'node.toml');
  fs.writeFileSync(file, '# mine\nserver = "http://old"\naccepted_spaces = ["personal"]\n\n[profiles.cl]\nargv = ["cl"]');
  enroll({ server: 'http://127.0.0.1:8791', nodeId: 'n-2', token: 'rostr_x', file });
  const c = loadConfig(file);
  assert.deepEqual([c.host.type, c.host.session, c.profiles.cl.argv], ['herdr', 'default', ['cl']]);
  const once = fs.readFileSync(file, 'utf8');
  enroll({ server: 'http://127.0.0.1:8791', nodeId: 'n-2', token: 'rostr_x', file, set: { session: 'work2' } });
  assert.equal(fs.readFileSync(file, 'utf8'), once); // not a second table, and not this call's session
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

test('a T3 Code node: the template has its [host] address and [register], and nothing about launching', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-enroll-'));
  const file = path.join(dir, 'node.t3.toml');
  const r = enroll({ server: 'https://rostr.example.net', nodeId: 'n-t3', token: 'rostr_secret', file, host: 't3code' });
  assert.equal(r.tokenFile, path.join(dir, 'node.t3.token'));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^\[host\] .*\ntype = "t3code"\nurl = "http:\/\/localhost:3773" /m);
  assert.match(text, /^# \[register\]/m);
  assert.doesNotMatch(text, /profiles|buzz/);
  const c = loadConfig(file); // the template is a valid config as it is
  assert.deepEqual([c.host, c.register], [{ type: 't3code', url: 'http://localhost:3773', subagents: false, home: null }, null]);
  // the herdr template still offers launch profiles and Buzz settings, and no [register] it does not need to work
  const herdr = path.join(dir, 'node.toml');
  enroll({ server: 'https://rostr.example.net', nodeId: 'n-1', token: 'rostr_secret', file: herdr });
  const herdrText = fs.readFileSync(herdr, 'utf8');
  assert.match(herdrText, /^# \[profiles\.claude\]/m);
  assert.match(herdrText, /^# \[channels\.buzz\]/m);
  assert.doesNotMatch(herdrText, /\[register\]|url = /);
  assert.throws(() => enroll({ server: 'https://rostr.example.net', nodeId: 'n', token: 'rostr_x', file: path.join(dir, 'x.toml'), host: 'screen' }), /"screen" is not a host this client knows \(herdr, t3code\)/);
});

test('rostr-node enroll --host t3code says what is next: its spaces and [register], then the sign-in; login is refused where no host asks for one', () => {
  const bin = path.join(__dirname, '../bin/rostr-node');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
  const env = { PATH: process.env.PATH, HOME: cliHome };
  const file = path.join(cliHome, '.config/rostr/node.t3.toml');
  const t3 = spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', 'n-t3', '--host', 't3code', '--config', file], { input: 'rostr_t3\n', encoding: 'utf8', env });
  assert.equal(t3.status, 0, t3.stderr);
  assert.equal(t3.stdout, `enrolled: wrote ${file} and ${file.replace(/\.toml$/, '.token')} (0600). Next: set accepted_spaces and [register] in ${file}, `
    + `then sign the node in to its host with \`rostr-node login --config ${file}\`.\n`);
  const herdr = spawnSync(process.execPath, [bin, 'enroll', 'https://rostr.example.net', 'n-1'], { input: 'rostr_h\n', encoding: 'utf8', env });
  assert.match(herdr.stdout, /Next: set accepted_spaces and \[profiles\.\*\] in \S+node\.toml\.\n$/);
  const login = spawnSync(process.execPath, [bin, 'login'], { encoding: 'utf8', env });
  assert.equal(login.status, 1);
  assert.equal(login.stderr, 'rostr-node login: a herdr node needs no sign-in\n');
  // a T3 Code environment that does not answer: the sign-in says so and leaves nothing behind
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('http://localhost:3773', 'http://127.0.0.1:1'));
  const down = spawnSync(process.execPath, [bin, 'login', '--config', file], { encoding: 'utf8', env });
  assert.equal(down.status, 1);
  assert.match(down.stderr, /^rostr-node login: finding the sign-in: http:\/\/127\.0\.0\.1:1\/\.well-known\/oauth-protected-resource\/mcp does not answer/);
  assert.equal(fs.existsSync(file.replace(/\.toml$/, '.host.json')), false);
});
