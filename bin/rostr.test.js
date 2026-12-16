'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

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
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: raw ? JSON.parse(raw) : null });
    const route = routes[`${req.method} ${req.url}`] || [404, { error: 'not_found', detail: 'no such route' }];
    if (typeof route === 'function') return route(res); // a response that is not the API's JSON
    const [status, payload] = route;
    res.writeHead(status, { 'content-type': 'application/json' });
    return res.end(payload === undefined ? '' : JSON.stringify(payload));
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

test('help flags print usage at the top level and after subcommands without making an API call', async () => {
  for (const flag of ['--help', '-h']) {
    for (const command of [[], ['agents'], ['node', 'add']]) {
      const r = await run([...command, flag]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^usage:\n\s+rostr me/m);
      assert.equal(r.stderr, '');
    }
  }
  assert.deepEqual(requests, []);
});

test('contact --json prints the contact and sends the token', async () => {
  routes[`GET /v1/agents/${CIO}/contact?type=herdr-pane`] = [200, CONTACT];
  const r = await run(['contact', CIO, '--type', 'herdr-pane', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), CONTACT);
  assert.equal(requests[0].auth, 'Bearer rostr_test');
});

test('agent wake posts a JSON body, which a Tailscale-identified server requires of every POST', async () => {
  routes[`POST /v1/agents/${CIO}/wake`] = [200, { agent: { id: CIO, name: 'CIO' } }];
  const r = await run(['agent', 'wake', CIO, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(requests[0].type, 'application/json');
  assert.deepEqual(requests[0].body, {});
});

test('contact without --json prints type, state and text per channel, and runnable commands', async () => {
  routes['GET /v1/agents/cio/contact'] = [200, CONTACT];
  const r = await run(['contact', 'cio']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^CIO \(0192f1c4-.*\) in work: working$/m);
  assert.match(r.stdout, /^ {2}herdr-pane ok pane w25:p4 on workstation$/m);
  // behind ssh the remote command is one argument, so the remote shell parses it exactly once
  assert.ok(r.stdout.includes(`\n    prompt: ssh alice@workstation 'herdr agent prompt cio '\\''<text>'\\'''\n`), r.stdout);
  assert.ok(r.stdout.includes(`\n    status: ssh alice@workstation 'herdr agent get cio'\n`), r.stdout);
  assert.match(r.stdout, /^ {2}buzz attached Buzz #CIO \(npub1cio\) on wss:\/\/relay\.example\.net$/m);
});

const paneChannel = (commands) => ({
  agent: CONTACT.agent, status: 'idle',
  channels: [{ ...CONTACT.channels[0], display: { text: 'pane w25:p4 on workstation', commands } }],
});

test('contact shows pane commands, not agent prompt, for an asleep agent', async () => {
  routes['GET /v1/agents/cio/contact'] = [200, { ...paneChannel({
    send_text: ['herdr', 'pane', 'send-text', 'w25:p4', '<text>'],
    submit: ['herdr', 'pane', 'send-keys', 'w25:p4', 'enter'],
  }), status: 'asleep' }];
  const r = await run(['contact', 'cio']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /in work: asleep\n/);
  assert.match(r.stdout, /send_text: herdr pane send-text w25:p4 '<text>'\n/);
  assert.match(r.stdout, /submit: herdr pane send-keys w25:p4 enter\n/);
  assert.doesNotMatch(r.stdout, /prompt:/);
});

test('contact prints a local command as it is and quotes every word of the ssh prefix', async () => {
  routes['GET /v1/agents/cio/contact'] = [200, paneChannel({ prompt: ['herdr', 'agent', 'prompt', 'cio', '<text>'] })];
  let r = await run(['contact', 'cio']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ {4}prompt: herdr agent prompt cio '<text>'$/m);
  routes['GET /v1/agents/cio/contact'] = [200, paneChannel({
    status: ['herdr', 'agent', 'get', 'cio'], remote_prefix: ['ssh', 'alice@workstation; touch /tmp/x #'],
  })];
  r = await run(['contact', 'cio']);
  assert.match(r.stdout, /^ {4}status: ssh 'alice@workstation; touch \/tmp\/x #' 'herdr agent get cio'$/m);
});

test('contact skips commands a node described badly instead of failing', async () => {
  const good = ['herdr', 'agent', 'read', 'cio'];
  routes['GET /v1/agents/cio/contact'] = [200, paneChannel({ prompt: 'herdr agent prompt cio', status: ['herdr', 5], attach: [], read: good })];
  let r = await run(['contact', 'cio']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `CIO (${CIO}) in work: idle\n  herdr-pane ok pane w25:p4 on workstation\n    read: herdr agent read cio\n`);
  // a prefix that cannot be rendered would turn remote commands into local ones: print none
  for (const commands of ['herdr agent get cio', [good], { read: good, remote_prefix: 'ssh alice@workstation' }]) {
    routes['GET /v1/agents/cio/contact'] = [200, paneChannel(commands)];
    r = await run(['contact', 'cio']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `CIO (${CIO}) in work: idle\n  herdr-pane ok pane w25:p4 on workstation\n`, JSON.stringify(commands));
  }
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

test('schedule add and edit reject malformed, non-object or empty config before sending a request', async () => {
  for (const command of [['schedule', 'add'], ['schedule', 'edit', CIO]]) {
    for (const config of ['', '{', 'null', '[]', '"value"', 'false', '0', '{}']) {
      const r = await run([...command, '--config', config]);
      assert.equal(r.code, 64, `${command.join(' ')} with ${JSON.stringify(config)}: ${r.stderr}`);
      assert.equal(r.stdout, '');
      assert.equal(requests.length, 0, 'invalid config must not reach the API');
    }
  }
});

test('schedule mutations reject missing config, missing id and unsupported arguments without requests', async () => {
  const commands = [
    ['schedule', 'add'],
    ['schedule', 'edit', CIO],
    ['schedule', 'edit', '--config', '{"enabled":false}'],
    ['schedule', 'edit', '', '--config', '{"enabled":false}'],
    ['schedule', 'add', '--config', '{"name":"backup"}', '--execute'],
    ['schedule', 'edit', CIO, '--config', '{"enabled":false}', 'extra'],
  ];
  for (const command of commands) {
    const r = await run(command);
    assert.equal(r.code, 64, `${command.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.equal(requests.length, 0, 'invalid arguments must not send a mutation');
  }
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

test('grant add --tag splits at the first colon only: a tag may contain colons', async () => {
  routes['POST /v1/grants'] = [201, { grant: { id: 'g1' } }];
  const r = await run(['grant', 'add', '--principal', CIO, '--role', 'operator', '--tag', 'work:team:review']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(requests[0].body.object, { space: 'work', tag: 'team:review' });
  for (const tag of ['work', 'work:', ':review']) {
    const bad = await run(['grant', 'add', '--principal', CIO, '--role', 'operator', '--tag', tag]);
    assert.equal(bad.code, 64, tag);
    assert.match(bad.stderr, /--tag must look like space:tag/);
  }
  assert.equal(requests.length, 1);
});

test('principal add prints the new id, its first token\'s id and the token', async () => {
  routes['POST /v1/principals'] = [201, {
    principal: { id: '0192f1c4-3333-7000-8000-000000000001', type: 'service', name: 'waker' },
    token: { id: '0192f1c4-4444-7000-8000-000000000001', token: 'rostr_abc', scope: 'member' },
  }];
  const r = await run(['principal', 'add', '--type', 'service', '--name', 'waker', '--scope', 'member']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '0192f1c4-3333-7000-8000-000000000001 0192f1c4-4444-7000-8000-000000000001 rostr_abc\n');
  assert.deepEqual(requests[0].body, { type: 'service', name: 'waker', scope: 'member' });
});

test('token create prints the token id with the token; token rm revokes by that id', async () => {
  const T = '0192f1c4-4444-7000-8000-000000000002';
  routes['POST /v1/tokens'] = [201, { id: T, token: 'rostr_def', principal_id: CIO, scope: 'viewer' }];
  routes[`DELETE /v1/tokens/${T}`] = [204, undefined];
  const made = await run(['token', 'create', '--scope', 'viewer']);
  assert.equal(made.code, 0, made.stderr);
  assert.equal(made.stdout, `${T} rostr_def\n`);
  assert.deepEqual(requests[0].body, { scope: 'viewer' });
  const gone = await run(['token', 'rm', made.stdout.split(' ')[0]]);
  assert.equal(gone.code, 0, gone.stderr);
  assert.equal(gone.stdout, `revoked token ${T}\n`);
  assert.deepEqual([requests[1].method, requests[1].url], ['DELETE', `/v1/tokens/${T}`]);
  const again = await run(['token', 'rm', 'nope']);
  assert.equal(again.code, 1);
});

test('space add creates a space; node add enrols a computer and prints its id and token', async () => {
  routes['POST /v1/spaces'] = [201, { space: { id: 's1', slug: 'work', name: 'Work', join_rules: {}, created_at: 'x' } }];
  routes['POST /v1/nodes'] = [201, { id: 'n1', token: 'rostr_node' }];
  const space = await run(['space', 'add', 'work', '--name', 'Work']);
  assert.equal(space.code, 0, space.stderr);
  assert.equal(space.stdout, 'created space work\n');
  assert.deepEqual(requests[0].body, { slug: 'work', name: 'Work' });
  const node = await run(['node', 'add', '--name', 'workstation', '--ssh-target', 'alice@workstation']);
  assert.equal(node.code, 0, node.stderr);
  assert.equal(node.stdout, 'n1 rostr_node\n');
  assert.deepEqual(requests[1].body, { name: 'workstation', ssh_target: 'alice@workstation' });
  const plain = await run(['node', 'add', '--name', 'laptop', '--json']);
  assert.deepEqual(JSON.parse(plain.stdout), { id: 'n1', token: 'rostr_node' });
  assert.deepEqual(requests[2].body, { name: 'laptop' });
  for (const args of [['space', 'add', '--name', 'Work'], ['space', 'add', 'work'], ['node', 'add']]) {
    const bad = await run(args);
    assert.equal(bad.code, 64, args.join(' '));
  }
  assert.equal(requests.length, 3);
});

test('schedule rm deletes the inventory record', async () => {
  routes['DELETE /v1/schedules/sched-1'] = [204, undefined];
  const r = await run(['schedule', 'rm', 'sched-1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'removed schedule inventory record sched-1\n');
  assert.equal(requests[0].method, 'DELETE');
  const none = await run(['schedule', 'rm', '']);
  assert.equal(none.code, 64);
  assert.equal(requests.length, 1);
});

test('--json prints JSON for the commands whose answer has no body', async () => {
  const P = '0192f1c4-3333-7000-8000-000000000002';
  const cases = [
    [['channel', 'rm', 'ops', 'c1'], 'DELETE /v1/agents/ops/channels/c1', { removed: 'c1' }],
    [['schedule', 'rm', 'sched-1'], 'DELETE /v1/schedules/sched-1', { removed: 'sched-1' }],
    [['grant', 'rm', 'g1'], 'DELETE /v1/grants/g1', { revoked: 'g1' }],
    [['token', 'rm', 't1'], 'DELETE /v1/tokens/t1', { revoked: 't1' }],
    [['principal', 'tailscale', P, 'none'], `DELETE /v1/principals/${P}/tailscale`, { unlinked: P }],
  ];
  for (const [args, route, expected] of cases) {
    routes[route] = [204, undefined];
    const r = await run([...args, '--json']);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), expected);
  }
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


test('agent show prints the agent with who it reports to', async () => {
  const agent = { id: CIO, name: 'dev', space_slug: 'work', node_name: 'workstation', node_state: 'online', status: 'working', kind: 'omp',
    profile: 'omp', cwd: '/w/a', workspace_label: null, tags: [], enabled: true, relaunch_on_exit: true, revision: 7, notes: '',
    channels: [], tokens: [], links: {}, artifacts: [], last_active_at: null,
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

const inferenceAgent = (inference, kind = 'omp') => ({
  id: CIO, name: 'dev', space_slug: 'work', node_name: 'workstation', node_state: 'online', status: 'idle', kind,
  profile: kind, cwd: '/home/alice/app', workspace_label: null, tags: [], enabled: true, relaunch_on_exit: true,
  revision: 1, notes: '', channels: [], tokens: [], links: {}, artifacts: [], last_active_at: null, reports_to: null, inference,
});

test("agent show: each channel with its label when the node gave one; a kind rostr has no name for is shown as its id", async () => {
  const agent = { ...inferenceAgent(null, 'gemini'), name: 'Fix the build', channels: [
    { id: 'c1', type: 't3-thread', source: 'observed', label: 'Fix the build', state: 'ok' },
    { id: 'c2', type: 'buzz', source: 'configured', label: null, state: 'pending' }] };
  routes['GET /v1/agents/dev'] = [200, { agent }];
  routes['GET /v1/agents'] = [200, { agents: [agent] }];
  const shown = (await run(['agent', 'show', 'dev'])).stdout;
  assert.match(shown, /^ {2}channel {6}t3-thread ok Fix the build$/m);
  assert.match(shown, /^ {2}channel {6}buzz pending$/m);
  assert.match(shown, /^ {2}model {8}Model not reported · gemini$/m);
  assert.match((await run(['agents'])).stdout, /Fix the build\s+work\s+workstation\s+gemini\s/);
});

test('sleep-after reads policy, preserves duration spelling, and sends null for off', async () => {
  routes['GET /v1/settings/sleep-after'] = [200, { sleep_after: null }];
  routes['PUT /v1/settings/sleep-after'] = [200, { sleep_after: '90m' }];
  assert.equal((await run(['sleep-after'])).stdout, 'off\n');
  assert.deepEqual(JSON.parse((await run(['sleep-after', '--json', '90m'])).stdout), { sleep_after: '90m' });
  routes['PUT /v1/settings/sleep-after'] = [200, { sleep_after: null }];
  assert.equal((await run(['sleep-after', 'off'])).stdout, 'off\n');
  assert.equal((await run(['sleep-after', 'off', '90m'])).code, 64);
  assert.deepEqual(requests.map(({ method, body }) => [method, body]),
    [['GET', null], ['PUT', { sleep_after: '90m' }], ['PUT', { sleep_after: null }]]);
});

test('sleep-after --space reads and updates a space override, sending null for default', async () => {
  routes['GET /v1/spaces/work/sleep-after'] = [200, { sleep_after: null }];
  routes['PUT /v1/spaces/work/sleep-after'] = [200, { sleep_after: '4h' }];
  assert.equal((await run(['sleep-after', '--space', 'work'])).stdout, 'default\n');
  assert.deepEqual(JSON.parse((await run(['sleep-after', '--space', 'work', '--json', '4h'])).stdout), { sleep_after: '4h' });
  routes['PUT /v1/spaces/work/sleep-after'] = [200, { sleep_after: 'never' }];
  assert.equal((await run(['sleep-after', '--space', 'work', 'never'])).stdout, 'never\n');
  routes['PUT /v1/spaces/work/sleep-after'] = [200, { sleep_after: null }];
  assert.equal((await run(['sleep-after', '--space', 'work', 'default'])).stdout, 'default\n');
  assert.equal((await run(['sleep-after', '--space', 'work', 'off'])).code, 64);
  assert.equal((await run(['sleep-after', '--space', ''])).code, 64);
  assert.equal((await run(['sleep-after', '--space', '   '])).code, 64);
  assert.deepEqual(requests.map(({ method, url, body }) => [method, url, body]), [
    ['GET', '/v1/spaces/work/sleep-after', null],
    ['PUT', '/v1/spaces/work/sleep-after', { sleep_after: '4h' }],
    ['PUT', '/v1/spaces/work/sleep-after', { sleep_after: 'never' }],
    ['PUT', '/v1/spaces/work/sleep-after', { sleep_after: null }],
  ]);
});

test('asleep agents can be found, inspected, edited, and woken', async () => {
  const now = '2026-11-30T00:00:00.000Z';
  const agent = { ...inferenceAgent(null), status: 'asleep', asleep_at: now, sleep_reason: 'idle 24h', sleep_after: '24h' };
  routes['GET /v1/agents?status=asleep'] = [200, { agents: [agent] }];
  routes['GET /v1/agents/dev'] = [200, { agent }];
  routes['PATCH /v1/agents/dev'] = [200, { agent }];
  const awake = { agent: { ...agent, status: 'idle', asleep_at: null, sleep_reason: null, last_wake_at: now } };
  routes['POST /v1/agents/dev/wake'] = [200, awake];
  assert.match((await run(['agents', '--status', 'asleep'])).stdout, /\basleep\b/);
  assert.match((await run(['agent', 'show', 'dev'])).stdout, /sleep reason {2}idle 24h/);
  assert.equal((await run(['agent', 'edit', 'dev', '--sleep-after', 'never'])).code, 0);
  assert.equal((await run(['agent', 'edit', 'dev', '--sleep-after', 'default'])).code, 0);
  assert.deepEqual(requests.slice(2).map((r) => r.body), [{ sleep_after: 'never' }, { sleep_after: null }]);
  const wake = await run(['agent', 'wake', 'dev', '--json']);
  assert.deepEqual(JSON.parse(wake.stdout), awake);
});
const inferenceObservation = (fields, source = 'omp-selection', reported_at = '2026-10-23T12:34:56.000Z') => ({
  ...fields, source, reported_at,
});

test('agents preserves raw model/provider and the distinction between automatic selection and reported effort', async () => {
  const inference = {
    model: inferenceObservation({ id: 'org/model-v2', provider: 'custom-provider' }),
    effort: inferenceObservation({ configured: 'auto', level: 'xhigh' }, 'omp-thinking'),
  };
  routes['GET /v1/agents'] = [200, { agents: [inferenceAgent(inference)] }];
  const r = await run(['agents']);
  assert.equal(r.code, 0, r.stderr);
  const [header, row] = r.stdout.trimEnd().split('\n').map((line) => line.split(/ {2,}/));
  const fields = Object.fromEntries(header.map((key, i) => [key, row[i]]));
  assert.equal(fields['MODEL (LAST REPORTED)'], 'org/model-v2 · provider custom-provider');
  assert.equal(fields['EFFORT (LAST REPORTED)'], 'auto → xhigh (reported level)');
  assert.doesNotMatch(r.stdout, /fixed|frontier|budget/i);
});

test('agent inference does not invent missing models, providers, selectors or effort levels', async () => {
  const cases = [
    { kind: 'claude', inference: null, model: 'Model not reported · Claude Code', effort: 'Effort not reported' },
    { kind: 'codex', inference: { model: inferenceObservation({ id: null, provider: 'local-provider' }, 'codex-session', null), effort: null },
      model: 'Model not reported · provider local-provider · Codex', effort: 'Effort not reported' },
    { inference: { model: inferenceObservation({ id: 'raw/model-id', provider: null }), effort: inferenceObservation({ configured: 'auto', level: null }) },
      model: 'raw/model-id', effort: 'configured auto; level not reported' },
    { inference: { model: null, effort: inferenceObservation({ configured: null, level: 'high' }) },
      model: 'Model not reported · OMP', effort: 'high (reported level; selector not reported)' },
    { inference: { model: null, effort: inferenceObservation({ configured: 'off', level: null }) },
      model: 'Model not reported · OMP', effort: 'configured off; level not reported' },
    { inference: { model: null, effort: inferenceObservation({ configured: null, level: 'off' }) },
      model: 'Model not reported · OMP', effort: 'off (reported level; selector not reported)' },
  ];
  for (const c of cases) {
    const agent = inferenceAgent(c.inference, c.kind);
    routes['GET /v1/agents/dev'] = [200, { agent }];
    const shown = await run(['agent', 'show', 'dev']);
    assert.equal(shown.code, 0, shown.stderr);
    const fields = Object.fromEntries(shown.stdout.trimEnd().split('\n').slice(1).map((line) => line.trimStart().split(/ {2,}/)));
    assert.equal(fields.model, c.model);
    assert.equal(fields.effort, c.effort);
    assert.doesNotMatch(shown.stdout, /fixed|frontier|budget/i);
  }
});

test('agent show reports separate observation provenance and unknown timestamps without substituting now', async () => {
  const agent = inferenceAgent({
    model: inferenceObservation({ id: 'claude-sonnet-5-5', provider: null }, 'claude-response'),
    effort: inferenceObservation({ configured: null, level: 'medium' }, 'claude-response', null),
  }, 'claude');
  routes['GET /v1/agents/dev'] = [200, { agent }];
  const r = await run(['agent', 'show', 'dev']);
  assert.equal(r.code, 0, r.stderr);
  const fields = Object.fromEntries(r.stdout.trimEnd().split('\n').slice(1).map((line) => line.trimStart().split(/ {2,}/)));
  assert.equal(fields['model source'], 'claude-response');
  assert.equal(fields['model last reported'], '2026-10-23T12:34:56.000Z');
  assert.equal(fields['effort source'], 'claude-response');
  assert.equal(fields['effort last reported'], 'Not reported');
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

const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/; // every control character but the line ends the CLI writes itself

test('text output escapes control characters in what the API returned; --json stays exact', async () => {
  const name = 'ok\u001b]52;c;ZXZpbA==\u0007\u001b[2J\nforged-row';
  const agent = { ...inferenceAgent(null), name, notes: 'a\u009bnote\u007f', workspace_label: 'tab\there',
    tokens: [{ source: 'herdr-pane', name: 'title', text: '\u001b]0;pwned\u0007' }] };
  routes['GET /v1/agents'] = [200, { agents: [agent] }];
  routes['GET /v1/agents/dev'] = [200, { agent }];
  routes['GET /v1/agents/dev/contact'] = [200, {
    agent: { id: CIO, name, space: 'work' }, status: 'idle',
    channels: [{ id: 'c1', type: 'buzz', source: 'configured', config: {}, display: { text: 'Buzz\r\u001b[1mbold' }, state: 'failed', reason: 'died\u001b[0m' }],
  }];
  const list = await run(['agents']);
  assert.equal(list.code, 0, list.stderr);
  assert.doesNotMatch(list.stdout, CONTROL);
  assert.equal(list.stdout.trimEnd().split('\n').length, 2, 'a newline in a name must not start a row');
  assert.ok(list.stdout.includes('ok\\x1b]52;c;ZXZpbA==\\x07\\x1b[2J\\x0aforged-row'), list.stdout);
  const shown = await run(['agent', 'show', 'dev']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.doesNotMatch(shown.stdout, CONTROL);
  assert.match(shown.stdout, /^ {2}token {8}herdr-pane title: \\x1b\]0;pwned\\x07$/m);
  assert.match(shown.stdout, /^ {2}notes {8}a\\x9bnote\\x7f$/m);
  assert.match(shown.stdout, /^ {2}label {8}tab\\x09here$/m);
  const contact = await run(['contact', 'dev']);
  assert.equal(contact.code, 0, contact.stderr);
  assert.doesNotMatch(contact.stdout, CONTROL);
  assert.match(contact.stdout, /^ {2}buzz failed Buzz\\x0d\\x1b\[1mbold \(died\\x1b\[0m\)$/m);
  const json = await run(['agent', 'show', 'dev', '--json']);
  assert.deepEqual(JSON.parse(json.stdout), { agent });
});

test('an answer that is not JSON, an error page and a body cut short each give one clear line', async () => {
  routes['GET /metrics'] = (res) => { res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }); res.end('# TYPE rostr_agent_up gauge\n'); };
  let r = await run(['get', '/metrics']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'rostr: GET /metrics: the response is not JSON (content-type text/plain; version=0.0.4)\n');
  routes['GET /v1/agents'] = (res) => { res.writeHead(502, { 'content-type': 'text/html' }); res.end(`<!doctype html>\u001b[2J${'<p>bad gateway</p>\n'.repeat(500)}`); };
  r = await run(['agents']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^rostr: HTTP 502 GET \/v1\/agents: <!doctype html>\\x1b\[2J<p>bad gateway<\/p>\\x0a/);
  assert.ok(r.stderr.length < 2200, `${r.stderr.length} characters`);
  assert.equal(r.stderr.trimEnd().split('\n').length, 1);
  routes['GET /v1/agents'] = (res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' }); res.write('{"agents":['); setTimeout(() => res.destroy(), 50); };
  r = await run(['agents']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^rostr: GET \/v1\/agents: \S.*\n$/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

test('a reader that stops early (rostr … | head) ends the CLI quietly', async () => {
  routes['GET /v1/big'] = [200, { rows: Array.from({ length: 20000 }, (_, i) => `row ${i} ${'x'.repeat(40)}`) }];
  const child = spawn(process.execPath, [CLI, 'get', '/v1/big'], { env: { ...process.env, ROSTR_URL: base, ROSTR_TOKEN: 'rostr_test' } });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.once('data', () => child.stdout.destroy());
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(stderr, '');
  assert.equal(code, 0);
});

test('adopt sends the instance id; the old --pane flag and a missing --instance are usage errors and send nothing', async () => {
  routes['POST /v1/agents/adopt'] = [201, { agent: { id: CIO, name: 'ops' } }];
  const args = ['adopt', '--node', 'n1', '--space', 'work', '--name', 'ops', '--profile', 'omp'];
  const r = await run([...args, '--instance', 'w3:p1', '--expires', 'none']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `adopted ${CIO} ops\n`);
  assert.deepEqual(requests[0].body, { node: 'n1', instance_id: 'w3:p1', space: 'work', name: 'ops', profile: 'omp', expires_at: null });
  for (const bad of [args, [...args, '--pane', 'w3:p1']]) assert.equal((await run(bad)).code, 64, bad.join(' '));
  assert.equal(requests.length, 1);
  // the name and the profile are the server's to default from the instance: left out, they are not sent
  assert.equal((await run(['adopt', '--node', 'n1', '--space', 'work', '--instance', 'thread-1'])).code, 0);
  assert.deepEqual(requests[1].body, { node: 'n1', instance_id: 'thread-1', space: 'work' });
});

test('agent rebind posts to /v1/agents/:ref/rebind with optional profile, name and takeover; missing flags are usage errors', async () => {
  routes[`POST /v1/agents/${CIO}/rebind`] = [200, { agent: { id: CIO, name: 'Standing Thread', revision: 4 } }];
  const r = await run(['agent', 'rebind', CIO, '--node', 'n2', '--instance', 'thread-1', '--takeover']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `rebound ${CIO} Standing Thread\n`);
  assert.deepEqual(requests[0].body, { node: 'n2', instance_id: 'thread-1', takeover: true });

  const full = await run(['agent', 'rebind', CIO, '--node', 'n1', '--instance', 'w2:p1', '--profile', 'claude', '--name', 'ops', '--json']);
  assert.equal(full.code, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), { agent: { id: CIO, name: 'Standing Thread', revision: 4 } });
  assert.deepEqual(requests[1].body, { node: 'n1', instance_id: 'w2:p1', profile: 'claude', name: 'ops' });

  const guarded = await run(['agent', 'rebind', CIO, '--node', 'n2', '--instance', 'thread-1',
    '--takeover-registered', '--expect-cwd', '/work/cio', '--relaunch']);
  assert.equal(guarded.code, 0, guarded.stderr);
  assert.deepEqual(requests[2].body, { node: 'n2', instance_id: 'thread-1', takeover_registered: true, expect_cwd: '/work/cio', relaunch_on_exit: true });

  for (const bad of [
    ['agent', 'rebind', '--node', 'n1', '--instance', 'w1:p1'],
    ['agent', 'rebind', CIO, '--node', 'n1'],
    ['agent', 'rebind', CIO, '--instance', 'w1:p1'],
    ['agent', 'rebind', CIO, '--node', 'n1', '--instance', 'w1:p1', '--takeover', '--takeover-registered'],
  ]) assert.equal((await run(bad)).code, 64, bad.join(' '));
  assert.equal(requests.length, 3);
});
