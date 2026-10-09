'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const CLI = path.join(__dirname, 'rostr');
const CIO = '0192f1c4-7a10-7c3e-9b1d-5e8f0aa3f9c2';
const CONTACT = {
  agent: { id: CIO, name: 'CIO', space: 'work' },
  status: 'working',
  channels: [{
    id: '0192f1c4-5555-7000-8000-000000000001',
    type: 'herdr-pane', source: 'observed', node: { id: '0192f1c4-0000-7000-8000-000000000001', name: 'workstation' },
    config: { herdr_session: 'default', socket_path: '/home/alice/.config/herdr/herdr.sock', pane_id: 'w25:p4', herdr_name: 'cio' },
    display: {
      text: 'pane w25:p4 on workstation',
      commands: {
        prompt: ['herdr', 'agent', 'prompt', 'cio', '<text>'],
        status: ['herdr', 'agent', 'get', 'cio'],
        remote_prefix: ['ssh', 'alice@workstation'],
      },
    },
    state: 'ok', verified_at: '2026-10-06T14:02:11Z', changed_at: '2026-10-06T09:40:02Z',
  }, {
    id: '0192f1c4-5555-7000-8000-000000000002',
    type: 'buzz', source: 'configured',
    config: { identity: 'CIO', npub: 'npub1cio', relay: 'wss://relay.example.net', channel: 'f896c12d' },
    display: { text: 'Buzz #CIO (npub1cio) on wss://relay.example.net' },
    state: 'attached', verified_at: '2026-10-06T14:02:11Z', changed_at: '2026-10-06T09:40:05Z',
  }],
};

let base;
let routes;
let requests;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    const [status, payload] = routes[`${req.method} ${req.url}`] || [404, { error: 'not_found', detail: 'no such route' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(payload === undefined ? '' : JSON.stringify(payload));
  });
});

before(() => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  resolve();
})));
const tmpDirs = [];
const tmpDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
after(() => { server.close(); for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
beforeEach(() => { routes = {}; requests = []; });

// execFile, not execFileSync: the stub server runs in this process's event loop. An env value undefined unsets it.
function run(args, env = {}) {
  const merged = { ...process.env, ROSTR_URL: base, ROSTR_TOKEN: 'rostr_test', ...env };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: merged },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

test('contact --json prints the contact and sends the token', async () => {
  routes[`GET /v1/agents/${CIO}/contact?type=herdr-pane`] = [200, CONTACT];
  const r = await run(['contact', CIO, '--type', 'herdr-pane', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), CONTACT);
  assert.equal(requests[0].auth, 'Bearer rostr_test');
});

test('contact without --json prints type, state and text per channel, and runnable commands', async () => {
  routes['GET /v1/agents/cio/contact'] = [200, CONTACT];
  const r = await run(['contact', 'cio']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^CIO \(0192f1c4-.*\) in work: working$/m);
  assert.match(r.stdout, /^ {2}herdr-pane ok pane w25:p4 on workstation$/m);
  assert.match(r.stdout, /^ {4}prompt: ssh alice@workstation herdr agent prompt cio '<text>'$/m);
  assert.match(r.stdout, /^ {2}buzz attached Buzz #CIO \(npub1cio\) on wss:\/\/relay\.example\.net$/m);
});

test('contact without --json shows a channel with no display yet, and why one failed', async () => {
  routes['GET /v1/agents/ops/contact'] = [200, {
    agent: { id: CIO, name: 'ops', space: 'work' },
    status: 'missing',
    channels: [
      { id: '0192f1c4-5555-7000-8000-000000000003', type: 'buzz', source: 'configured', config: { identity: 'ops' },
        display: null, state: 'pending', verified_at: null, changed_at: '2026-10-06T14:00:00Z' },
      { id: '0192f1c4-5555-7000-8000-000000000004', type: 'slack', source: 'configured', config: { channel: '#ops' },
        display: null, state: 'failed', reason: 'no plug-in "slack" on this node',
        verified_at: '2026-10-06T14:00:30Z', changed_at: '2026-10-06T14:00:30Z' },
    ],
  }];
  const r = await run(['contact', 'ops']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `ops (${CIO}) in work: missing\n  buzz pending -\n  slack failed - (no plug-in "slack" on this node)\n`);
});

test('contact 404 exits 1 with the error on stderr', async () => {
  const r = await run(['contact', 'nobody', '--json']);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /HTTP 404 .*not_found/);
});

test('contact 409 ambiguous exits 1 and shows the candidates', async () => {
  routes['GET /v1/agents/cio/contact'] = [409, {
    error: 'ambiguous', detail: 'cio matches 2 agents',
    candidates: [{ id: CIO, name: 'cio', space: 'work', node: 'workstation' },
      { id: '0192f1c4-7a10-7c3e-9b1d-000000b0b0b0', name: 'cio', space: 'personal', node: 'workstation' }],
  }];
  const r = await run(['contact', 'cio', '--json']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /HTTP 409/);
  assert.match(r.stderr, /0192f1c4-7a10-7c3e-9b1d-000000b0b0b0/);
});

test('contact 409 with no usable channel exits 1', async () => {
  routes['GET /v1/agents/cio/contact?type=herdr-pane'] = [409, { error: 'no_channel', detail: 'cio has no usable herdr-pane channel', status: 'missing' }];
  const r = await run(['contact', 'cio', '--type', 'herdr-pane', '--json']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /missing/);
});

test('contact 403 exits 2', async () => {
  routes['GET /v1/agents/cio/contact'] = [403, { error: 'forbidden', detail: 'needs contact' }];
  const r = await run(['contact', 'cio']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /HTTP 403/);
});

test('agent add posts the agent and prints its id', async () => {
  routes['POST /v1/agents'] = [201, { agent: { id: CIO, name: 'CIO', revision: 1 } }];
  const r = await run(['agent', 'add', '--space', 'work', '--name', 'CIO', '--kind', 'omp',
    '--node', '0192f1c4-0000-7000-8000-000000000001', '--profile', 'omp',
    '--cwd', '/home/alice/agents/CIO', '--label', 'CIO', '--tag', 'exec', '--tag', 'ops']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `created ${CIO} CIO\n`);
  assert.deepEqual(requests[0].body, {
    space: 'work', name: 'CIO', kind: 'omp', node: '0192f1c4-0000-7000-8000-000000000001', profile: 'omp',
    cwd: '/home/alice/agents/CIO', workspace_label: 'CIO', tags: ['exec', 'ops'],
    enabled: true, resume: true, relaunch_on_exit: true,
  });
});

test('agent add without a required flag is a usage error and sends nothing', async () => {
  const r = await run(['agent', 'add', '--space', 'work', '--name', 'CIO']);
  assert.equal(r.code, 64);
  assert.match(r.stderr, /missing --kind, --node, --profile, --cwd/);
  assert.equal(requests.length, 0);
});

test('grant add sends a principal grant on a space (slug resolved by the server)', async () => {
  routes['POST /v1/grants'] = [201, { grant: { id: '0192f1c4-2222-7000-8000-000000000001' } }];
  const r = await run(['grant', 'add', '--principal', CIO, '--role', 'member', '--space', 'personal']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '0192f1c4-2222-7000-8000-000000000001\n');
  assert.deepEqual(requests[0].body, {
    role: 'member', subject_type: 'principal', subject: { principal: CIO },
    object_type: 'space', object: { space: 'personal' },
  });
});

test('unreachable server exits 1', async () => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const r = await run(['agents'], { ROSTR_URL: `http://127.0.0.1:${port}` });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ECONNREFUSED/);
});

test('principal add prints the new id and its first token', async () => {
  routes['POST /v1/principals'] = [201, {
    principal: { id: '0192f1c4-3333-7000-8000-000000000001', type: 'service', name: 'waker' },
    token: { id: '0192f1c4-4444-7000-8000-000000000001', token: 'rostr_abc', scope: 'member' },
  }];
  const r = await run(['principal', 'add', '--type', 'service', '--name', 'waker', '--scope', 'member']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '0192f1c4-3333-7000-8000-000000000001 rostr_abc\n');
  assert.deepEqual(requests[0].body, { type: 'service', name: 'waker', scope: 'member' });
});

test('principal tailscale links a login with PUT; none unlinks with DELETE', async () => {
  const P = '0192f1c4-3333-7000-8000-000000000002';
  routes[`PUT /v1/principals/${P}/tailscale`] = [200, { tailscale: { id: 'c1', principal_id: P, login: 'bob@example.net', created_at: '2026-10-06T12:00:00.000Z' } }];
  routes[`DELETE /v1/principals/${P}/tailscale`] = [204, undefined];
  const link = await run(['principal', 'tailscale', P, 'bob@example.net']);
  assert.equal(link.code, 0, link.stderr);
  assert.equal(link.stdout, `linked bob@example.net to ${P}\n`);
  assert.deepEqual(requests[0].body, { login: 'bob@example.net' });
  const unlink = await run(['principal', 'tailscale', P, 'none']);
  assert.equal(unlink.code, 0, unlink.stderr);
  assert.equal(unlink.stdout, `unlinked the Tailscale login of ${P}\n`);
  assert.equal(requests[1].method, 'DELETE');
});

const CHAN = '0192f1c4-5555-7000-8000-000000000009';

test('channel add posts the type, the config object and ord, and prints the id', async () => {
  routes['POST /v1/agents/ops/channels'] = [201, { channel: { id: CHAN, type: 'buzz', state: 'pending' } }];
  const r = await run(['channel', 'add', 'ops', '--type', 'buzz',
    '--config', '{"identity":"ops","relay":"wss://relay.example.net"}', '--ord', '2']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `added channel ${CHAN}\n`);
  assert.deepEqual(requests[0].body, {
    type: 'buzz', config: { identity: 'ops', relay: 'wss://relay.example.net' }, ord: 2,
  });
});

test('channel add with a config that is not a JSON object, or a bad ord, is a usage error and sends nothing', async () => {
  for (const config of ['identity=ops', '[1,2]', 'null', '"ops"', '42']) {
    const r = await run(['channel', 'add', 'ops', '--type', 'buzz', '--config', config]);
    assert.equal(r.code, 64, config);
    assert.match(r.stderr, /--config must be a JSON object/);
  }
  const noConfig = await run(['channel', 'add', 'ops', '--type', 'buzz']);
  assert.equal(noConfig.code, 64);
  assert.match(noConfig.stderr, /missing --config/);
  const badOrd = await run(['channel', 'add', 'ops', '--type', 'buzz', '--config', '{}', '--ord', 'first']);
  assert.equal(badOrd.code, 64);
  assert.match(badOrd.stderr, /--ord must be an integer/);
  assert.equal(requests.length, 0);
});

test('channel rm deletes the channel', async () => {
  routes[`DELETE /v1/agents/ops/channels/${CHAN}`] = [204, undefined];
  const r = await run(['channel', 'rm', 'ops', CHAN]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `removed channel ${CHAN}\n`);
  assert.equal(requests[0].method, 'DELETE');
});

const USAGE_PAGE = {
  from: '2026-10-05T00:00:00.000Z', to: '2026-10-06T00:00:00.000Z', by: ['agent', 'role'],
  rows: [
    { agent_id: CIO, agent: 'CIO', role: 'main', input: 19728, output: 147, cache_read: 12416, cache_write: 0, reasoning: 10, cost: 0.217, cost_complete: true },
    { agent_id: CIO, agent: 'CIO', role: 'subagent', input: 100, output: 3, cache_read: 0, cache_write: 50, reasoning: 0, cost: 0, cost_complete: false },
  ],
};

test('usage sends the window and filters and prints a table with a total; + marks unknown prices', async () => {
  routes['GET /v1/usage?from=2026-10-05T00%3A00%3A00.000Z&to=2026-10-06T00%3A00%3A00.000Z&space=work&agent=CIO&node=workstation&by=agent%2Crole'] = [200, USAGE_PAGE];
  const r = await run(['usage', '--since', '2026-10-05T00:00:00Z', '--until', '2026-10-06T00:00:00Z', '--space', 'work', '--agent', 'CIO',
    '--node', 'workstation', '--by', 'agent,role']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, [
    '2026-10-05T00:00:00.000Z – 2026-10-06T00:00:00.000Z',
    'AGENT  ROLE      INPUT  OUTPUT  CACHE_READ  CACHE_WRITE  REASONING  COST',
    'CIO    main      19728  147     12416       0            10         $0.22',
    'CIO    subagent  100    3       0           50           0          $0.00+',
    'TOTAL            19828  150     12416       50           10         $0.22+',
    '+ includes usage without a known price',
    '',
  ].join('\n'));
});

test('usage --since 7d asks from seven days ago; a bad --since is a usage error and sends nothing', async () => {
  routes['GET /v1/usage'] = [200, { ...USAGE_PAGE, by: ['agent'], rows: [] }];
  const bare = await run(['usage', '--json']);
  assert.equal(bare.code, 0, bare.stderr);
  assert.deepEqual(JSON.parse(bare.stdout).rows, []);
  const r = await run(['usage', '--since', '7d']);
  const from = Date.parse(new URL(requests[1].url, base).searchParams.get('from'));
  assert.ok(Math.abs(Date.now() - 7 * 86_400_000 - from) < 10_000, requests[1].url);
  assert.equal(r.code, 1);
  const bad = await run(['usage', '--since', 'last week']);
  assert.equal(bad.code, 64);
  assert.match(bad.stderr, /--since must be like 24h, 7d or an ISO time/);
  assert.equal(requests.length, 2);
});

test('agent add --reports-to sends the ref; agent edit --reports-to none clears it with null', async () => {
  routes['POST /v1/agents'] = [201, { agent: { id: CIO, name: 'CIO', revision: 1 } }];
  routes['PATCH /v1/agents/dev'] = [200, { agent: { id: CIO, name: 'dev', revision: 2 } }];
  const add = await run(['agent', 'add', '--space', 'work', '--name', 'CIO', '--kind', 'omp', '--node', 'n', '--profile', 'omp',
    '--cwd', '/a', '--reports-to', 'CTO']);
  assert.equal(add.code, 0, add.stderr);
  assert.equal(requests[0].body.reports_to, 'CTO');
  const set = await run(['agent', 'edit', 'dev', '--reports-to', CIO]);
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual(requests[1].body, { reports_to: CIO });
  const clear = await run(['agent', 'edit', 'dev', '--reports-to', 'none']);
  assert.equal(clear.code, 0, clear.stderr);
  assert.deepEqual(requests[2].body, { reports_to: null });
});

test('agents lists REPORTS TO: the name, (hidden) for an agent the caller cannot see, - for none', async () => {
  const row = (name, reports_to) => ({ id: name, name, space_slug: 'work', node_name: 'workstation', kind: 'omp', status: 'idle', reports_to });
  routes['GET /v1/agents'] = [200, { agents: [
    row('dev', { type: 'agent', principal_id: CIO, agent_id: CIO, name: 'CIO', space: 'work', retired: false }),
    row('ops', { type: 'person', principal_id: 'p1', name: 'alice' }),
    row('spy', { hidden: true }),
    row('CIO', null),
  ] }];
  const r = await run(['agents']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.trimEnd().split('\n');
  assert.match(lines[0], /STATUS {2}REPORTS TO$/);
  assert.deepEqual(lines.slice(1).map((l) => l.split(/ {2,}/).at(-1)), ['CIO', 'alice', '(hidden)', '-']);
});

test('agent show prints the agent with who it reports to', async () => {
  const agent = { id: CIO, name: 'dev', space_slug: 'work', node_name: 'workstation', node_state: 'online', status: 'working', kind: 'omp',
    profile: 'omp', cwd: '/w/a', workspace_label: null, tags: [], enabled: true, relaunch_on_exit: true, revision: 7, notes: '',
    channels: [], tokens: [], links: {}, last_active_at: null,
    reports_to: { type: 'agent', principal_id: 'p', agent_id: 'p', name: 'CIO', space: 'work', retired: true } };
  routes['GET /v1/agents/dev'] = [200, { agent }];
  let r = await run(['agent', 'show', 'dev']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^dev \(0192f1c4-.*\)$/m);
  assert.match(r.stdout, /^ {2}reports to {3}CIO \(work, retired\)$/m);
  routes['GET /v1/agents/dev'] = [200, { agent: { ...agent, reports_to: { hidden: true } } }];
  r = await run(['agent', 'show', 'dev']);
  assert.match(r.stdout, /^ {2}reports to {3}\(hidden\)$/m);
  routes['GET /v1/agents/dev'] = [200, { agent: { ...agent, reports_to: null } }];
  r = await run(['agent', 'show', 'dev']);
  assert.match(r.stdout, /^ {2}reports to {3}-$/m);
});

test('agent show prints last active, relaunch, one line per token, link and channel; none of them when absent', async () => {
  const agent = { id: CIO, name: 'dev', space_slug: 'work', node_name: 'workstation', node_state: 'online', status: 'working', kind: 'omp',
    profile: 'omp', cwd: '/w/a', workspace_label: null, tags: [], enabled: true, relaunch_on_exit: false, revision: 7, notes: '',
    reports_to: null, last_active_at: '2026-10-09T12:00:00.000Z',
    tokens: [{ source: 'herdr-pane', name: 'title', text: 'fixing login' }, { source: 'herdr-workspace', name: 'prompt', text: 'make it work' }],
    links: { web: 'https://workstation.example.net:7317/?pane=w1%3Ap1' },
    channels: [{ id: 'c1', type: 'herdr-pane', source: 'observed', state: 'ok' }] };
  routes['GET /v1/agents/dev'] = [200, { agent }];
  let r = await run(['agent', 'show', 'dev']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ {2}last active {2}2026-10-09T12:00:00\.000Z$/m);
  assert.match(r.stdout, /^ {2}relaunch {5}false$/m);
  assert.match(r.stdout, /^ {2}token {8}herdr-pane title: fixing login\n {2}token {8}herdr-workspace prompt: make it work$/m);
  assert.match(r.stdout, /^ {2}link {9}web https:\/\/workstation\.example\.net:7317\/\?pane=w1%3Ap1$/m);
  assert.match(r.stdout, /^ {2}channel {6}herdr-pane ok$/m);
  routes['GET /v1/agents/dev'] = [200, { agent: { ...agent, last_active_at: null, tokens: [], links: {}, channels: [] } }];
  r = await run(['agent', 'show', 'dev']);
  assert.match(r.stdout, /^ {2}last active {2}-$/m);
  assert.doesNotMatch(r.stdout, /token|link|channel/);
});

const P = '0192f1c4-1111-7000-8000-000000000001';
const grant = (role, object_type, object, expires_at = null) => ({ id: `g-${role}-${object_type}`, subject_type: 'principal',
  subject: { principal: P }, role, object_type, object, expires_at, issued_by: P, created_at: '2026-10-01T00:00:00Z', revoked_at: null });
const ME = {
  principal: { id: P, type: 'person', name: 'alice', created_at: '2026-10-01T00:00:00Z' },
  tailscale_login: 'alice@example.net',
  credentials: [{ id: 'c1', provider: 'token', scope: null, created_at: '2026-10-01T00:00:00Z', last_used_at: null }],
  grants: [
    grant('owner', 'space', { space: 's-work' }),
    grant('member', 'tag', { space: 's-work', tag: 'review' }),
    grant('operator', 'agent', { agent: CIO }, '2027-01-01T00:00:00Z'),
    grant('viewer', 'agent', { agent: 'a-retired' }),
    grant('operator', 'node', { node: 'n1' }),
  ],
};

test('me prints the caller, its Tailscale login and its grants with the names it can list', async () => {
  routes['GET /v1/me'] = [200, ME];
  routes['GET /v1/spaces'] = [200, { spaces: [{ id: 's-work', slug: 'work', name: 'Work', join_rules: {}, created_at: 'x' }] }];
  routes['GET /v1/agents'] = [200, { agents: [{ id: CIO, name: 'CIO' }] }];
  routes['GET /v1/nodes'] = [200, { nodes: [{ id: 'n1', name: 'workstation' }] }];
  const r = await run(['me']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, [`alice (person, ${P})`, 'tailscale login: alice@example.net', 'grants:',
    '  owner on space work', '  member on tag work:review', '  operator on agent CIO, expires 2027-01-01T00:00:00Z',
    '  viewer on agent a-retired', '  operator on node workstation', ''].join('\n'));
});

test('me without grants or login asks nothing more; --json prints GET /v1/me as is', async () => {
  const bare = { ...ME, principal: { ...ME.principal, type: 'service', name: 'dashboard' }, tailscale_login: null, grants: [] };
  routes['GET /v1/me'] = [200, bare];
  let r = await run(['me']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `dashboard (service, ${P})\ntailscale login: -\ngrants: none\n`);
  assert.equal(requests.length, 1);
  routes['GET /v1/me'] = [200, ME];
  r = await run(['me', '--json']);
  assert.deepEqual(JSON.parse(r.stdout), ME);
  assert.equal(requests.length, 2);
});

function configHome(text) {
  const dir = tmpDir('rostr-cli-');
  if (text !== undefined) {
    fs.mkdirSync(path.join(dir, 'rostr'));
    fs.writeFileSync(path.join(dir, 'rostr', 'cli.env'), text);
  }
  return dir;
}

test('without ROSTR_URL the CLI reads both keys from cli.env: quotes stripped, export, comments and other keys ignored', async () => {
  routes['GET /v1/me'] = [200, ME];
  const dir = configHome(`# rostr\nOTHER=x\nROSTR_URL="${base}"\nexport ROSTR_TOKEN='rostr_file'\n`);
  const r = await run(['me', '--json'], { ROSTR_URL: undefined, ROSTR_TOKEN: undefined, XDG_CONFIG_HOME: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(requests[0].auth, 'Bearer rostr_file');
});

test('the environment wins per key: its token over the file\'s; with ROSTR_URL set the file is not read', async () => {
  routes['GET /v1/me'] = [200, ME];
  const dir = configHome(`ROSTR_URL=${base}\nROSTR_TOKEN=rostr_file\n`);
  let r = await run(['me', '--json'], { ROSTR_URL: undefined, ROSTR_TOKEN: 'rostr_env', XDG_CONFIG_HOME: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(requests[0].auth, 'Bearer rostr_env');
  r = await run(['me', '--json'], { ROSTR_TOKEN: undefined, XDG_CONFIG_HOME: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(requests[1].auth, undefined, 'no token: no authorization header');
});

test('cli.env lives under ~/.config without XDG_CONFIG_HOME; no URL anywhere names both places and exits 64', async () => {
  routes['GET /v1/me'] = [200, ME];
  const home = tmpDir('rostr-home-');
  fs.mkdirSync(path.join(home, '.config', 'rostr'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'rostr', 'cli.env'), `ROSTR_URL=${base}\n`);
  let r = await run(['me', '--json'], { ROSTR_URL: undefined, ROSTR_TOKEN: undefined, XDG_CONFIG_HOME: undefined, HOME: home });
  assert.equal(r.code, 0, r.stderr);
  const empty = configHome();
  r = await run(['me'], { ROSTR_URL: undefined, XDG_CONFIG_HOME: empty });
  assert.equal(r.code, 64);
  assert.match(r.stderr, new RegExp(`ROSTR_URL .*environment.*${path.join(empty, 'rostr', 'cli.env')}`));
  assert.equal(requests.length, 1);
});

test('get sends one GET of the path with the token and prints the JSON; a path without / is a usage error', async () => {
  const page = { events: [{ seq: 4, type: 'launched' }], next: 4 };
  routes['GET /v1/events?agent=reviewer&limit=1000'] = [200, page];
  let r = await run(['get', '/v1/events?agent=reviewer&limit=1000']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), page);
  assert.deepEqual(requests.map((q) => [q.method, q.auth]), [['GET', 'Bearer rostr_test']]);
  r = await run(['get', 'v1/nodes']);
  assert.equal(r.code, 64);
  assert.match(r.stderr, /must start with \//);
  r = await run(['get', '/v1/nodes/nope']);
  assert.equal(r.code, 1);
  assert.equal(requests.length, 2);
});
