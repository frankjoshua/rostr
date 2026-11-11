const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
process.env.HOME = home; // os.homedir() follows HOME, so ~ expands into the temp dir
for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'ROSTR_NODE_CONFIG', 'XDG_CONFIG_HOME']) delete process.env[v]; // a herdr pane sets the first
const { loadConfig, readToken, configPath, timings } = require('./config');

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
  assert.equal(c.may_sleep, false);
  assert.deepEqual(c.profiles, {
    cl: { argv: ['cl'], env: {} },
    pl: { argv: ['pl', '--flag'], env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') } },
  });
  assert.deepEqual(c.channels, {});
  assert.deepEqual(c.usage, { prices: {} });
});

test('[register]: absent is off; space is an accepted space; label is a regex with a capture group; repo is a boolean; profiles name kinds and profiles of this file', () => {
  assert.equal(loadConfig(write(GOOD)).register, null);
  const c = loadConfig(write(`${GOOD}[register]\nspace = "personal"\nprofiles = { claude = "cl" }\n`));
  assert.deepEqual(c.register, { space: 'personal', profiles: { claude: 'cl' }, label: null, repo: false });
  const l = loadConfig(write(`${GOOD}[register]\nspace = "work"\nlabel = '^([A-Za-z][A-Za-z_]*)-[0-9]+$'\nrepo = true\nprofiles = {}\n`));
  assert.equal(l.register.label.exec('CTO-68')[1], 'CTO');
  assert.equal(l.register.repo, true);
  const bad = (body, re) => assert.throws(() => loadConfig(write(`${GOOD}[register]\n${body}\n`)), re);
  bad('profiles = {}', /register\.space must name the space/);
  bad('space = "other"\nprofiles = {}', /register\.space "other" is not in accepted_spaces/);
  bad("space = 'work'\nlabel = '^(CTO-[0-9]+'\nprofiles = {}", /register\.label is not a valid regular expression/);
  bad("space = 'work'\nlabel = '^CTO-[0-9]+$'\nprofiles = {}", /register\.label must have a capture group/);
  bad("space = 'work'\nlabel = '^(?:CTO)-[0-9]+$'\nprofiles = {}", /register\.label must have a capture group/);
  bad("space = 'work'\nrepo = 'yes'\nprofiles = {}", /register\.repo must be true or false/);
  bad("space = 'work'", /register\.profiles must be a table/);
  bad("space = 'work'\nprofiles = { claude = \"nope\" }", /register\.profiles\.claude must name a \[profiles\.<name>\]/);
  bad("space = 'work'\nprofiles = { gemini = \"cl\" }", /register\.profiles: unknown kind "gemini"/);
  bad("space = 'work'\nprofiles = {}\nmanager = 1", /register: unknown key "manager"/);
  assert.throws(() => loadConfig(write(`${GOOD}[workers]\nrepo = true\nprofiles = {}\n`)), /unknown key "workers"/);
});

test("may_sleep: a boolean, false when absent; each session's file has its own", () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  assert.equal(loadConfig(write(`${head}may_sleep = true\n`)).may_sleep, true);
  assert.equal(loadConfig(write(`${head}may_sleep = true\n`), 'work2').may_sleep, true);
  assert.equal(loadConfig(write(head), 'work2').may_sleep, false);
  assert.equal(loadConfig(write(`${head}may_sleep = false\n`)).may_sleep, false);
  assert.throws(() => loadConfig(write(`${head}may_sleep = "yes"\n`)), /may_sleep must be true or false/);
});

test('http server maps to ws://, explicit token_file and herdr_session kept', () => {
  const c = loadConfig(write('server = "http://127.0.0.1:8791"\nnode_id = "n1"\ntoken_file = "/tmp/t.token"\nherdr_session = "rostr-test"\naccepted_spaces = []\n'), 'rostr-test');
  assert.equal(c.ws_url, 'ws://127.0.0.1:8791/v1/node');
  assert.equal(c.token_file, '/tmp/t.token');
  assert.equal(c.herdr_session, 'rostr-test');
  assert.equal(c.ssh_target, null);
  assert.deepEqual(c.profiles, {});
});

test("a named session's config: herdr_session and token_file default to that session's; another session's file is an error", () => {
  const file = write('server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n');
  const c = loadConfig(file, 'work2');
  assert.equal(c.herdr_session, 'work2');
  assert.equal(c.token_file, path.join(home, '.config/rostr/node.work2.token')); // never the default node's token
  assert.equal(loadConfig(file, 'default').token_file, path.join(home, '.config/rostr/node.token'));
  assert.throws(() => loadConfig(write('server = "http://x"\nnode_id = "n"\nherdr_session = "work2"\naccepted_spaces = []\n'), 'default'),
    /herdr_session = "work2" but this is the config of herdr session "default"/);
  assert.throws(() => loadConfig(write('server = "http://x"\nnode_id = "n"\nherdr_session = "default"\naccepted_spaces = []\n'), 'work2'),
    /herdr_session = "default" but this is the config of herdr session "work2"/);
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
  // the plug-in checks its own keys: [channels.buzz] marks is gone (rostr asks `bridge status`)
  assert.throws(() => loadConfig(write(`${head}[channels.buzz]\nbridge = "~/b/bridge"\nmarks = "~/m"\n`)),
    /channels\.buzz: unknown key "marks" \(known: bridge, identities, scope\)/);
  assert.deepEqual(loadConfig(write(`${head}[channels.other]\nanything = 1\n`)).channels, { other: { anything: 1 } }); // no plug-in here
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

test('[links]: absent is null; name = http(s) template with known placeholders; each problem names its key', () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  assert.equal(loadConfig(write(head)).links, null);
  const c = loadConfig(write(`${head}[links]\nweb = "https://workstation.example.net:7317/?pane={pane_id}"\nlog_view = "http://x/{session}/{workspace_id}/{herdr_name}"\n`));
  assert.deepEqual(c.links, { web: 'https://workstation.example.net:7317/?pane={pane_id}', log_view: 'http://x/{session}/{workspace_id}/{herdr_name}' });
  const bad = (body, re) => assert.throws(() => loadConfig(write(`${head}[links]\n${body}\n`)), re);
  bad('Web = "https://x"', /links: name "Web" must match/);
  bad('web = "javascript:alert(1)"', /links\.web must be a string starting https:\/\/ or http:\/\//);
  bad('web = 1', /links\.web must be a string/);
  bad('web = "https://x/?pane={pane}"', /links\.web: unknown placeholder \{pane\}/);
  bad(Array.from({ length: 9 }, (_, i) => `l${i} = "https://x"`).join('\n'), /links: at most 8 links/);
  assert.throws(() => loadConfig(write(`${head}links = "https://x"\n`)), /links must be a table/);
});

test("configPath: node.toml for the default session, node.<session>.toml otherwise (the session from herdr's socket); ROSTR_NODE_CONFIG wins", () => {
  assert.equal(configPath(), path.join(home, '.config/rostr/node.toml'));
  assert.equal(configPath('default'), path.join(home, '.config/rostr/node.toml'));
  assert.equal(configPath('work2'), path.join(home, '.config/rostr/node.work2.toml'));
  process.env.HERDR_SOCKET_PATH = path.join(home, '.config/herdr/sessions/work2/herdr.sock'); // a hook of session work2
  assert.equal(configPath(), path.join(home, '.config/rostr/node.work2.toml'));
  delete process.env.HERDR_SOCKET_PATH;
  process.env.ROSTR_NODE_CONFIG = '/x/node.toml';
  assert.equal(configPath('work2'), '/x/node.toml');
  delete process.env.ROSTR_NODE_CONFIG;
});

test('readToken trims the token file and explains a missing one', () => {
  const tokenFile = path.join(home, 'node.token');
  assert.throws(() => readToken({ token_file: tokenFile }), /node\.token missing \(run `rostr-node enroll`\)/);
  fs.writeFileSync(tokenFile, 'rostr_abc\n');
  assert.equal(readToken({ token_file: tokenFile }), 'rostr_abc');
});

test('timings: the harness knobs ROSTR_IDLE_PASS_MS, ROSTR_HOLD_MS, ROSTR_DETECT_POLL_MS, ROSTR_DESIRED_WAIT_MS; unset leaves the default; a non-positive or non-integer value is an error', () => {
  const unset = { idlePassMs: undefined, holdMs: undefined, detectPollMs: undefined, desiredWaitMs: undefined };
  assert.deepEqual(timings({}), unset);
  assert.deepEqual(timings({ ROSTR_IDLE_PASS_MS: '5000', ROSTR_HOLD_MS: '5000', ROSTR_DETECT_POLL_MS: '500', ROSTR_DESIRED_WAIT_MS: '3000' }),
    { idlePassMs: 5000, holdMs: 5000, detectPollMs: 500, desiredWaitMs: 3000 });
  assert.deepEqual(timings({ ROSTR_HOLD_MS: '' }), unset);
  assert.throws(() => timings({ ROSTR_IDLE_PASS_MS: '0', ROSTR_HOLD_MS: '5s', ROSTR_DETECT_POLL_MS: '1.5', ROSTR_DESIRED_WAIT_MS: '-1' }),
    /ROSTR_IDLE_PASS_MS must be a positive whole number of milliseconds, ROSTR_HOLD_MS must be .*, ROSTR_DETECT_POLL_MS must be .*, ROSTR_DESIRED_WAIT_MS must be/);
});

test('a TOML syntax error names the file it is in', () => {
  const file = write('server = "https://rostr.example.net"\nnode_id = \n');
  assert.throws(() => loadConfig(file), (e) => e.message.startsWith(`${file}: `) && /TOML/.test(e.message));
});
