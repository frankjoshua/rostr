const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-home-'));
process.env.HOME = home; // os.homedir() follows HOME, so ~ expands into the temp dir
for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'ROSTR_NODE_CONFIG', 'ROSTR_NODE_STATE', 'HERDR_PLUGIN_STATE_DIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME']) delete process.env[v]; // a herdr pane sets the first
const { loadConfig, readToken, configPath, tokenFileFor, timings } = require('./config');

const HOST = '\n[host]\ntype = "herdr"\n';
// A config file with that text. Every node says which host it serves: the herdr table is added unless the text has
// its own [host] (or `bare`: exactly the text).
function write(text, { name = 'node.toml', bare = false } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-cfg-')), name);
  fs.writeFileSync(file, bare || /^\[host\]/m.test(text) ? text : `${text}${HOST}`);
  return file;
}

const GOOD = `
server = "https://rostr.example.net/"
node_id = "0192f1c4-0000-7000-8000-00000000a3f9"
ssh_target = "alice@workstation"
accepted_spaces = ["personal", "work"]

[host]
type = "herdr"

[profiles.cl]
argv = ["cl"]
[profiles.pl]
argv = ["pl", "--flag"]
env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }
`;

test('loads spec §6.2 config, applies defaults, expands ~', () => {
  const file = write(GOOD);
  const c = loadConfig(file);
  assert.equal(c.file, file);
  assert.equal(c.server, 'https://rostr.example.net');
  assert.equal(c.ws_url, 'wss://rostr.example.net/v1/node');
  assert.equal(c.token_file, path.join(path.dirname(file), 'node.token')); // beside the config, under its name
  assert.equal(c.node_id, '0192f1c4-0000-7000-8000-00000000a3f9');
  assert.equal(c.ssh_target, 'alice@workstation');
  assert.deepEqual(c.host, { type: 'herdr', session: 'default', label: null, repo: false });
  assert.equal(c.state_dir, path.join(home, '.local/state/herdr/plugins/rostr')); // where herdr keeps the plugin's state
  assert.deepEqual(c.accepted_spaces, ['personal', 'work']);
  assert.equal(c.may_sleep, false);
  assert.deepEqual(c.profiles, {
    cl: { argv: ['cl'], env: {} },
    pl: { argv: ['pl', '--flag'], env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') } },
  });
  assert.deepEqual(c.channels, {});
  assert.deepEqual(c.usage, { prices: {} });
});

test('[register]: absent is off; space and paths name accepted spaces; profiles name kinds and profiles of this file', () => {
  assert.equal(loadConfig(write(GOOD)).register, null);
  const c = loadConfig(write(`${GOOD}[register]\nspace = "personal"\nprofiles = { claude = "cl" }\n`));
  assert.deepEqual(c.register, { space: 'personal', profiles: { claude: 'cl' }, paths: [] });
  assert.deepEqual(loadConfig(write(`${GOOD}[register]\nspace = "work"\n`)).register, { space: 'work', profiles: {}, paths: [] }); // a host that launches nothing needs none
  const p = loadConfig(write(`${GOOD}[register]\nspace = "personal"\n[register.paths]\n"/home/alice/work/" = "work"\n"~/work/app" = "personal"\n"/srv" = "work"\n`));
  assert.deepEqual(p.register.paths, [[path.join(home, 'work/app'), 'personal'], ['/home/alice/work', 'work'], ['/srv', 'work']]); // cleaned, the longest first
  const bad = (body, re) => assert.throws(() => loadConfig(write(`${GOOD}[register]\n${body}\n`)), re);
  bad('profiles = {}', /register\.space must name the space/);
  bad('space = "other"\nprofiles = {}', /register\.space "other" is not in accepted_spaces/);
  bad("space = 'work'\nprofiles = 5", /register\.profiles must be a table/);
  bad("space = 'work'\nprofiles = { claude = \"nope\" }", /register\.profiles\.claude must name a \[profiles\.<name>\]/);
  bad("space = 'work'\nprofiles = { gemini = \"cl\" }", /register\.profiles: unknown kind "gemini"/);
  bad("space = 'work'\nprofiles = {}\nmanager = 1", /register: unknown key "manager"/);
  bad("space = 'work'\nlabel = 'x'", /register: unknown key "label"/); // how a host tells a worker is its own: [host]
  bad("space = 'work'\npaths = 1", /register\.paths must be a table/);
  bad("space = 'work'\n[register.paths]\n\"relative/dir\" = \"work\"", /register\.paths: "relative\/dir" must be an absolute folder/);
  bad("space = 'work'\n[register.paths]\n\"/srv\" = \"other\"", /register\.paths\."\/srv" must name one of accepted_spaces/);
  assert.throws(() => loadConfig(write(`${GOOD}[workers]\nrepo = true\nprofiles = {}\n`)), /unknown key "workers"/);
});

test('[host]: required; its type is a host this client knows; the rest is that host\'s own and its problems are named', () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  assert.throws(() => loadConfig(write(head, { bare: true })), /\[host\] must say which system this node serves: type = "herdr"/);
  assert.throws(() => loadConfig(write(`${head}[host]\nsession = "x"\n`)), /\[host\] must say which system/);
  assert.throws(() => loadConfig(write(`${head}[host]\ntype = "screen"\n`)), /host\.type "screen" is not a host this client knows \(herdr/);
  assert.throws(() => loadConfig(write(`${head}herdr_session = "default"\n`)), /unknown key "herdr_session"/);
  const l = loadConfig(write(`${head}[host]\ntype = "herdr"\nsession = "work2"\nlabel = '^([A-Za-z][A-Za-z_]*)-[0-9]+$'\nrepo = true\n`));
  assert.equal(l.host.session, 'work2');
  assert.equal(l.host.label.exec('CTO-68')[1], 'CTO');
  assert.equal(l.host.repo, true);
  assert.equal(l.state_dir, path.join(home, '.local/state/herdr/plugins/rostr/sessions/work2'));
  const bad = (body, re) => assert.throws(() => loadConfig(write(`${head}[host]\ntype = "herdr"\n${body}\n`)), re);
  bad("label = '^(CTO-[0-9]+'", /host: label is not a valid regular expression/);
  bad("label = '^CTO-[0-9]+$'", /host: label must have a capture group/);
  bad("label = '^(?:CTO)-[0-9]+$'", /host: label must have a capture group/);
  bad("repo = 'yes'", /host: repo must be true or false/);
  bad('session = "a/b"', /host: session "a\/b" is not a herdr session name/);
  bad('socket = "/x"', /host: unknown key "socket"/);
  bad("repo = 'yes'\nsocket = 1", /host: unknown key "socket"; repo must be true or false/);
});

test('state_dir: ROSTR_NODE_STATE, else where the host keeps a node\'s state (herdr: its plugin state directory, by session)', () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  const dir = (text = head) => loadConfig(write(text)).state_dir;
  // `rostr-node run` and the plugin actions run outside a hook must find the loop the hook started
  process.env.HERDR_PLUGIN_STATE_DIR = '/a';
  assert.equal(dir(), '/a'); // the default session's node
  assert.equal(dir(`${head}[host]\ntype = "herdr"\nsession = "work2"\n`), '/a/sessions/work2');
  process.env.ROSTR_NODE_STATE = '/b';
  assert.equal(dir(), '/b');
  for (const v of ['HERDR_PLUGIN_STATE_DIR', 'ROSTR_NODE_STATE']) delete process.env[v];
  process.env.XDG_STATE_HOME = '/x';
  assert.equal(dir(`${head}[host]\ntype = "herdr"\nsession = "work2"\n`), '/x/herdr/plugins/rostr/sessions/work2');
  assert.equal(dir(), '/x/herdr/plugins/rostr');
  delete process.env.XDG_STATE_HOME;
  assert.equal(dir(), path.join(home, '.local/state/herdr/plugins/rostr'));
});

test("may_sleep: a boolean, false when absent", () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  assert.equal(loadConfig(write(`${head}may_sleep = true\n`)).may_sleep, true);
  assert.equal(loadConfig(write(head)).may_sleep, false);
  assert.equal(loadConfig(write(`${head}may_sleep = false\n`)).may_sleep, false);
  assert.throws(() => loadConfig(write(`${head}may_sleep = "yes"\n`)), /may_sleep must be true or false/);
});

test('http server maps to ws://, explicit token_file kept', () => {
  const c = loadConfig(write('server = "http://127.0.0.1:8791"\nnode_id = "n1"\ntoken_file = "/tmp/t.token"\naccepted_spaces = []\n'));
  assert.equal(c.ws_url, 'ws://127.0.0.1:8791/v1/node');
  assert.equal(c.token_file, '/tmp/t.token');
  assert.equal(c.ssh_target, null);
  assert.deepEqual(c.profiles, {});
});

test("token_file defaults to the config file's own name: node.toml → node.token, node.work2.toml → node.work2.token", () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  const named = write(head, { name: 'node.work2.toml' });
  assert.equal(loadConfig(named).token_file, path.join(path.dirname(named), 'node.work2.token')); // never the default node's token
  assert.equal(tokenFileFor('/x/node.toml'), '/x/node.token');
  assert.equal(tokenFileFor('/x/rostr-t3'), '/x/rostr-t3.token');
  // a second argument (a sleep screen started before hosts passes its herdr session) changes nothing
  assert.deepEqual(loadConfig(named, 'default'), loadConfig(named));
});

test('rejects bad fields with one message naming each', () => {
  const file = write('server = "ftp://x"\naccepted_spaces = "personal"\ntypo = 1\n[host]\ntype = "herdr"\n[profiles.cl]\nargv = []\n');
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
  const file = write('server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n[host]\ntype = "herdr"\n[profiles.cl]\nargv = ["cl"]\nenv = { N = 1 }\n');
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

test('[[limits]]: absent is none; a tool with its own command unless argv says otherwise, ~ expanded; anything else is refused', () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  const limits = (body) => loadConfig(write(head + body)).limits;
  assert.deepEqual(limits(''), []);
  assert.deepEqual(limits('[[limits]]\nread = "codex"\nenv = { CODEX_HOME = "~/.codex-work" }\n[[limits]]\nread = "omp"\nargv = ["~/bin/omp", "--profile", "work"]\n[[limits]]\nread = "cursor"\n'), [
    { read: 'codex', argv: ['codex'], env: { CODEX_HOME: path.join(home, '.codex-work') } },
    { read: 'omp', argv: [path.join(home, 'bin/omp'), '--profile', 'work'], env: {} },
    { read: 'cursor', argv: null, env: {} }]);
  for (const [body, message] of [
    ['[limits]\nread = "omp"\n', /limits must be tables \[\[limits\]\]/], ['limits = ["omp"]\n', /limits must be tables \[\[limits\]\]/],
    ['[[limits]]\n', /limits\.read must be one of codex, claude, antigravity, cursor, omp/], ['[[limits]]\nread = "toString"\n', /limits\.read must be one of/],
    ['[[limits]]\nread = "omp"\nevery = 5\n', /limits: unknown key "every"/], ['[[limits]]\nread = "omp"\nargv = []\n', /argv of omp must be a non-empty list/],
    ['[[limits]]\nread = "cursor"\nargv = ["cursor-agent"]\n', /cursor runs no command/], ['[[limits]]\nread = "codex"\nenv = { A = 1 }\n', /env of codex must be a table of strings/],
  ]) assert.throws(() => limits(body), message, body);
});

test("[links]: absent is null; name = http(s) template with the host's placeholders; each problem names its key", () => {
  const head = 'server = "http://x"\nnode_id = "n"\naccepted_spaces = []\n';
  assert.equal(loadConfig(write(head)).links, null);
  const c = loadConfig(write(`${head}[links]\nweb = "https://workstation.example.net:7317/?pane={pane_id}"\nlog_view = "http://x/{session}/{workspace_id}/{herdr_name}"\n`));
  assert.deepEqual(c.links, { web: 'https://workstation.example.net:7317/?pane={pane_id}', log_view: 'http://x/{session}/{workspace_id}/{herdr_name}' });
  const bad = (body, re) => assert.throws(() => loadConfig(write(`${head}[links]\n${body}\n`)), re);
  bad('Web = "https://x"', /links: name "Web" must match/);
  bad('web = "javascript:alert(1)"', /links\.web must be a string starting https:\/\/ or http:\/\//);
  bad('web = 1', /links\.web must be a string/);
  bad('web = "https://x/?pane={pane}"', /links\.web: unknown placeholder \{pane\} \(known: \{pane_id\}, \{herdr_name\}, \{session\}, \{workspace_id\}\)/);
  bad(Array.from({ length: 9 }, (_, i) => `l${i} = "https://x"`).join('\n'), /links: at most 8 links/);
  assert.throws(() => loadConfig(write(`${head}links = "https://x"\n`)), /links must be a table/);
});

test('configPath: node.toml of the user, unless ROSTR_NODE_CONFIG names another file', () => {
  assert.equal(configPath(), path.join(home, '.config/rostr/node.toml'));
  process.env.HERDR_SOCKET_PATH = path.join(home, '.config/herdr/sessions/work2/herdr.sock'); // a pane of herdr session work2
  assert.equal(configPath(), path.join(home, '.config/rostr/node.toml')); // a host's environment decides nothing here
  delete process.env.HERDR_SOCKET_PATH;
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

test('a T3 Code node: [host] url, its own [links] placeholders, its own state directory, its sign-in beside the config', () => {
  const head = 'server = "http://x"\nnode_id = "n-t3"\naccepted_spaces = ["work"]\n';
  const file = write(`${head}[host]\ntype = "t3code"\nurl = "http://localhost:3773/mcp"\n\n[register]\nspace = "work"\n\n`
    + '[links]\nopen = "https://t3.example.net/{environment_id}/{thread_id}?p={project_id}"\n', { name: 'node.t3.toml' });
  const c = loadConfig(file);
  assert.deepEqual(c.host, { type: 't3code', url: 'http://localhost:3773', subagents: false, home: null });
  assert.deepEqual(c.register, { space: 'work', profiles: {}, paths: [] }); // no launch profile: a thread's provider is its profile
  assert.equal(c.state_dir, path.join(home, '.local/state/rostr/n-t3'));
  assert.equal(c.host_credential_file, file.replace(/\.toml$/, '.host.json'));
  assert.equal(c.token_file, file.replace(/\.toml$/, '.token'));
  const bad = (host, rest, re) => assert.throws(() => loadConfig(write(`${head}[host]\ntype = "t3code"\n${host}\n${rest}`)), re);
  bad('', '', /host: url must be the address of the T3 Code environment, e\.g\. "http:\/\/localhost:3773"/);
  bad('url = "http://localhost:3773"\nsession = "default"', '', /host: unknown key "session"/);
  bad('url = "http://localhost:3773"', '[links]\nweb = "https://x/?pane={pane_id}"\n', /links\.web: unknown placeholder \{pane_id\} \(known: \{environment_id\}, \{thread_id\}, \{project_id\}\)/);
});
