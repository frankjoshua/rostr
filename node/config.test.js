const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
process.env.HOME = home; // os.homedir() follows HOME, so ~ expands into the temp dir
const { loadConfig, readToken, configPath } = require('./config');

function write(text) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-cfg-')), 'node.toml');
  fs.writeFileSync(file, text);
  return file;
}

const GOOD = `
server = "https://rostr.example.net/"
node_id = "0192f1c4-0000-7000-8000-00000000a3f9"
ssh_target = "alice@workstation"
accepted_spaces = ["personal", "work"]

[profiles.cl]
argv = ["cl"]
[profiles.pl]
argv = ["pl", "--flag"]
env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }
`;

test('loads spec §6.2 config, applies defaults, expands ~', () => {
  const c = loadConfig(write(GOOD));
  assert.equal(c.server, 'https://rostr.example.net');
  assert.equal(c.ws_url, 'wss://rostr.example.net/v1/node');
  assert.equal(c.token_file, path.join(home, '.config/rostr/node.token'));
  assert.equal(c.node_id, '0192f1c4-0000-7000-8000-00000000a3f9');
  assert.equal(c.ssh_target, 'alice@workstation');
  assert.equal(c.herdr_session, 'default');
  assert.deepEqual(c.accepted_spaces, ['personal', 'work']);
  assert.deepEqual(c.profiles, {
    cl: { argv: ['cl'], env: {} },
    pl: { argv: ['pl', '--flag'], env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') } },
  });
  assert.deepEqual(c.channels, {});
  assert.deepEqual(c.usage, { prices: {} });
});

test('[workers]: absent is off; label is a regex with a capture group; profiles name kinds and profiles of this file', () => {
  assert.equal(loadConfig(write(GOOD)).workers, null);
  const c = loadConfig(write(`${GOOD}[workers]\nlabel = '^([A-Za-z][A-Za-z_]*)-[0-9]+$'\nprofiles = { claude = "cl" }\n`));
  assert.deepEqual(c.workers.profiles, { claude: 'cl' });
  assert.equal(c.workers.label.exec('CTO-68')[1], 'CTO');
  const bad = (body, re) => assert.throws(() => loadConfig(write(`${GOOD}[workers]\n${body}\n`)), re);
  bad("label = '^(CTO-[0-9]+'\nprofiles = {}", /workers\.label is not a valid regular expression/);
  bad("label = '^CTO-[0-9]+$'\nprofiles = {}", /workers\.label must have a capture group/);
  bad("label = '^(?:CTO)-[0-9]+$'\nprofiles = {}", /workers\.label must have a capture group/);
  bad('profiles = {}', /workers\.label must have a capture group/);
  bad("label = '^(\\w+)-1$'", /workers\.profiles must be a table/);
  bad("label = '^(\\w+)-1$'\nprofiles = { claude = \"nope\" }", /workers\.profiles\.claude must name a \[profiles\.<name>\]/);
  bad("label = '^(\\w+)-1$'\nprofiles = { gemini = \"cl\" }", /workers\.profiles: unknown kind "gemini"/);
  bad("label = '^(\\w+)-1$'\nprofiles = {}\nmanager = 1", /workers: unknown key "manager"/);
});

test('http server maps to ws://, explicit token_file and herdr_session kept', () => {
  const c = loadConfig(write('server = "http://127.0.0.1:8791"\nnode_id = "n1"\ntoken_file = "/tmp/t.token"\nherdr_session = "rostr-test"\naccepted_spaces = []\n'));
  assert.equal(c.ws_url, 'ws://127.0.0.1:8791/v1/node');
  assert.equal(c.token_file, '/tmp/t.token');
  assert.equal(c.herdr_session, 'rostr-test');
  assert.equal(c.ssh_target, null);
  assert.deepEqual(c.profiles, {});
});

test('rejects bad fields with one message naming each', () => {
  const file = write('server = "ftp://x"\naccepted_spaces = "personal"\ntypo = 1\n[profiles.cl]\nargv = []\n');
  assert.throws(() => loadConfig(file), (e) => {
    assert.match(e.message, /node\.toml/);
    assert.match(e.message, /unknown key "typo"/);
    assert.match(e.message, /server must be an http/);
    assert.match(e.message, /node_id missing/);
    assert.match(e.message, /accepted_spaces must be a list/);
    assert.match(e.message, /profiles\.cl\.argv must be a non-empty list/);
    return true;
  });
});

test('rejects non-string profile env values', () => {
  const file = write('server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n[profiles.cl]\nargv = ["cl"]\nenv = { N = 1 }\n');
  assert.throws(() => loadConfig(file), /profiles\.cl\.env must be a table of strings/);
});

test('[channels.<type>] tables pass through as plug-in settings; a non-table is rejected', () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  const c = loadConfig(write(`${head}[channels.buzz]\nbridge = "~/b/bridge"\nscope = false\n`));
  assert.deepEqual(c.channels, { buzz: { bridge: '~/b/bridge', scope: false } }); // ~ is the plug-in's to expand
  assert.throws(() => loadConfig(write(`${head}channels = { buzz = "x" }\n`)), /channels\.buzz must be a table \[channels\.buzz\]/);
  assert.throws(() => loadConfig(write(`${head}channels = 1\n`)), /channels must be tables/);
});

test('[usage.prices."<model>"]: USD per million tokens; cache prices default to 0; bad entries rejected', () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  const c = loadConfig(write(`${head}[usage.prices."claude-sonnet-5-5"]\ninput = 3.0\noutput = 15\ncache_read = 0.3\ncache_write = 3.75\n[usage.prices."gpt-5.6"]\ninput = 1.25\noutput = 10\n`));
  assert.deepEqual(c.usage.prices, {
    'claude-sonnet-5-5': { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
    'gpt-5.6': { input: 1.25, output: 10, cache_read: 0, cache_write: 0 },
  });
  assert.throws(() => loadConfig(write(`${head}[usage.prices.m]\ninput = 1\n`)), /usage\.prices\."m" must set input and output/);
  assert.throws(() => loadConfig(write(`${head}[usage.prices.m]\ninput = 1\noutput = -2\n`)), /usage\.prices\."m"/);
  assert.throws(() => loadConfig(write(`${head}[usage.prices.m]\ninput = 1\noutput = 2\nreasoning = 1\n`)), /usage\.prices\."m"/);
  assert.throws(() => loadConfig(write(`${head}[usage]\nprice = 1\n`)), /usage: unknown key "price"/);
});

test('configPath honours ROSTR_NODE_CONFIG', () => {
  delete process.env.ROSTR_NODE_CONFIG;
  assert.equal(configPath(), path.join(home, '.config/rostr/node.toml'));
  process.env.ROSTR_NODE_CONFIG = '/x/node.toml';
  assert.equal(configPath(), '/x/node.toml');
  delete process.env.ROSTR_NODE_CONFIG;
});

test('readToken trims the token file and explains a missing one', () => {
  const tokenFile = path.join(home, 'node.token');
  assert.throws(() => readToken({ token_file: tokenFile }), /node\.token missing \(run `rostr-node enroll`\)/);
  fs.writeFileSync(tokenFile, 'rostr_abc\n');
  assert.equal(readToken({ token_file: tokenFile }), 'rostr_abc');
});
