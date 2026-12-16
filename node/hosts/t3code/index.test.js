'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const adapter = require('./index');
const { mcpClient } = require('./mcp');
const { writeCredential, readCredential } = require('./oauth');
const { hostProblems, snapshotProblems } = require('../contract');
const { startFakeT3, thread } = require('../../../test/harness/bin/fake-t3');

const world = (threads = []) => ({
  environmentId: 'env-1', version: '0.1.13',
  projects: [{ id: 'p1', title: 'app', workspaceRoot: '/home/alice/app' }, { id: 'p2', title: 'docs', workspaceRoot: '/home/alice/docs' }],
  providers: [{ providerInstanceId: 'codex', driverKind: 'codex' }, { providerInstanceId: 'claudeAgent', driverKind: 'claudeAgent' }],
  threads,
});
const t1 = (over = {}) => thread({ threadId: 't1', projectId: 'p1', title: 'Fix the build', link: 'https://t3.example.net/threads/env-1/t1', ...over });
const t2 = (over = {}) => thread({ threadId: 't2', projectId: 'p2', title: 'Write the guide', providerInstanceId: 'claudeAgent', model: 'claude-example', ...over });

// The host over a fake environment, signed in. clock: what the adapter takes the time to be.
async function hostOn(t, state, { settings = {}, clock } = {}) {
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  const s = adapter.settings({ url: t3.url, ...settings });
  const token = t3.grant();
  const mcp = mcpClient({ url: `${t3.url}/mcp`, token: () => token, clientInfo: { name: 'rostr', version: '0' } });
  const host = adapter.hostOver(mcp, { settings: s, environmentId: state.environmentId, clock });
  const reads = () => t3.calls.splice(0).filter(([tool]) => tool === 't3_thread_read').map(([, args]) => args.threadId).sort();
  return { t3, host, s, reads, tools: () => t3.calls.splice(0).map(([tool]) => tool) };
}
const tmpConfig = (url) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-t3-'));
  return { file: path.join(dir, 'node.t3.toml'), host_credential_file: path.join(dir, 'node.t3.host.json'), host: adapter.settings({ url }) };
};
const credentialFor = (t3, over = {}) => ({ url: t3.url, access_token: t3.grant(), scope: 'orchestration:read', obtained_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(), environment_id: 'env-1', ...over });

test('settings: the environment\'s address, with or without its /mcp; nothing unknown', () => {
  assert.deepEqual(adapter.settings({ url: 'http://localhost:3773' }), { url: 'http://localhost:3773', subagents: false, home: null });
  assert.deepEqual(adapter.settings({ url: 'https://t3.example.net/mcp', subagents: true, home: '~/.t3-work/' }),
    { url: 'https://t3.example.net', subagents: true, home: path.join(os.homedir(), '.t3-work') });
  assert.equal(adapter.settings({ url: 'http://localhost:3773', home: '/srv/t3/../t3-work' }).home, '/srv/t3-work');
  assert.throws(() => adapter.settings({ url: 'http://localhost:3773', home: '.t3-work' }), /home must be the environment's data directory/);
  assert.throws(() => adapter.settings({ url: 'http://localhost:3773', home: 7 }), /home must be/);
  assert.throws(() => adapter.settings({}), /url must be the address of the T3 Code environment/);
  assert.throws(() => adapter.settings({ url: 'localhost:3773' }), /url must be the address/);
  assert.throws(() => adapter.settings({ url: 'http://localhost:3773', subagents: 'yes', session: 'main' }), /unknown key "session"; subagents must be true or false/);
});

test('the host keeps the adapter contract: its methods match its traits, its instances are in neutral names', async (t) => {
  const { host } = await hostOn(t, world([t1(), t2({ status: 'running' })]));
  assert.deepEqual(hostProblems(adapter, host), []);
  const snapshot = await host.observe();
  assert.deepEqual(snapshotProblems(snapshot), []);
  assert.equal(host.id, 'env-1');
});

test('observe: every unsettled thread of every project, described by T3', async (t) => {
  const { host } = await hostOn(t, world([
    t1({ worktreePath: '/home/alice/.t3/worktrees/app/fix', branch: 'fix/build', status: 'running' }),
    t2({ status: 'waiting', pendingRequestCount: 1 }),
    thread({ threadId: 't3', projectId: 'p1', title: 'Old work', settled: true, settledAt: '2026-10-06T10:00:00.000Z' }),
    thread({ threadId: 't4', projectId: 'p1', title: 'Put away', archived: true }),
  ]));
  const { instances } = await host.observe();
  assert.deepEqual(instances.map((p) => [p.id, p.kind, p.name, p.status, p.cwd, p.workspace_id, p.workspace_label, p.profile, p.session_id]), [
    ['t1', 'codex', 'Fix the build', 'working', '/home/alice/.t3/worktrees/app/fix', 'p1', 'app', 'codex', 't1'],
    ['t2', 'claude', 'Write the guide', 'blocked', '/home/alice/docs', 'p2', 'docs', 'claudeAgent', 't2'],
  ]);
  assert.deepEqual(instances[0].links, { web: 'https://t3.example.net/threads/env-1/t1' });
  assert.deepEqual(instances[0].tokens.map((x) => `${x.name}=${x.text}`), ['branch=fix/build', 'mode=full-access']);
  assert.deepEqual(instances[1].inference.model, { id: 'claude-example', provider: 'claudeAgent', source: 't3-thread', reported_at: '2026-10-06T12:00:00.000Z' });
});

test('observe with keep: a settled persistent thread stays observed as idle until archived or deleted', async (t) => {
  const state = world([
    t1({ status: 'completed', settled: true, settledAt: '2026-10-06T12:30:00.000Z', worktreePath: '/home/alice/.t3/worktrees/app/fix' }),
    t2({ status: 'completed', settled: true, archived: true }),
    thread({ threadId: 't-gone', projectId: 'p1', deleted: true }),
  ]);
  const { host } = await hostOn(t, state);
  assert.deepEqual((await host.observe()).instances, []);
  const { instances } = await host.observe({ keep: ['t1', 't2', 't-gone', 't1'] });
  assert.deepEqual(instances.map((p) => [p.id, p.status, p.cwd, p.workspace_label]),
    [['t1', 'idle', '/home/alice/.t3/worktrees/app/fix', 'app']]);
  assert.ok(instances[0].tokens.some((tok) => tok.name === 'settled' && tok.text === 'settled'));
  assert.deepEqual(snapshotProblems({ instances }), []);
  // once archived or deleted, even keep stops observing it so fate() can retire it
  state.threads[0] = t1({ status: 'completed', settled: true, archived: true });
  assert.deepEqual((await host.observe({ keep: ['t1'] })).instances, []);
});

test('observe reads a thread only when it is new, changed, or waiting in its run', async (t) => {
  const state = world([t1(), t2()]);
  const { host, reads } = await hostOn(t, state);
  await host.observe();
  assert.deepEqual(reads(), ['t1', 't2']);
  await host.observe();
  assert.deepEqual(reads(), []); // nothing moved
  state.threads[0] = t1({ updatedAt: '2026-10-06T12:05:00.000Z', title: 'Fix the build for good' });
  assert.equal((await host.observe()).instances[0].name, 'Fix the build for good');
  assert.deepEqual(reads(), ['t1']);
  // a waiting run may be waiting for a person: whether it is shows only in the thread, and changes without the list saying
  state.threads[1] = t2({ status: 'waiting' });
  assert.equal((await host.observe()).instances[1].status, 'working');
  state.threads[1] = t2({ status: 'waiting', pendingRequestCount: 1 });
  assert.equal((await host.observe()).instances[1].status, 'blocked');
  assert.deepEqual(reads(), ['t2', 't2']);
  // a thread that left and came back is read again
  state.threads[0] = t1({ settled: true });
  await host.observe();
  state.threads[0] = t1();
  reads();
  await host.observe();
  assert.deepEqual(reads(), ['t1', 't2']);
});

test('observe: the threads T3 keeps out of its own lists are no agents: subagents\' (unless asked for) and workflow steps', async (t) => {
  const threads = [
    t1(),
    thread({ threadId: 'sub', projectId: 'p1', title: 'Look up the API', parentThreadId: 't1', relationshipToParent: 'subagent', createdBy: 'agent', creationSource: 'provider' }),
    thread({ threadId: 'step', projectId: 'p1', title: 'Review code: review', createdBy: 'system', creationSource: 'server' }),
    thread({ threadId: 'fork', projectId: 'p1', title: 'Another way', parentThreadId: 't1', relationshipToParent: 'fork' }),
    thread({ threadId: 'sent', projectId: 'p1', title: 'Started by an agent', createdBy: 'agent', creationSource: 'mcp' }),
  ];
  const plain = await hostOn(t, world(threads));
  assert.deepEqual((await plain.host.observe()).instances.map((p) => p.id), ['t1', 'fork', 'sent']);
  assert.deepEqual(plain.reads(), ['fork', 'sent', 't1']); // and what is no agent is not read either
  const withSubagents = await hostOn(t, world(threads), { settings: { subagents: true } });
  assert.deepEqual((await withSubagents.host.observe()).instances.map((p) => [p.id, p.owner ?? null]),
    [['t1', null], ['sub', { instance: 't1' }], ['fork', null], ['sent', null]]);
});

test('observe: more threads and projects than one page holds are all read', async (t) => {
  const state = world(Array.from({ length: 230 }, (_, i) => thread({ threadId: `t${i}`, projectId: `p${i % 120}`, title: `Thread ${i}` })));
  state.projects = Array.from({ length: 120 }, (_, i) => ({ id: `p${i}`, title: `project ${i}`, workspaceRoot: `/home/alice/p${i}` }));
  const { host, t3 } = await hostOn(t, state);
  const { instances } = await host.observe();
  assert.equal(instances.length, 230);
  assert.deepEqual([instances[229].id, instances[229].workspace_label, instances[229].cwd], ['t229', 'project 109', '/home/alice/p109']);
  const cursors = (tool) => t3.calls.filter(([name]) => name === tool).map(([, args]) => args.cursor);
  assert.deepEqual([cursors('t3_thread_list'), cursors('t3_project_list')], [[0, 100, 200], [0, 100]]);
});

test('observe: project titles and provider kinds are taken as read for a minute, and asked anew at once for one not known', async (t) => {
  const state = world([t1()]);
  let now = 1_000_000;
  const { host, tools } = await hostOn(t, state, { clock: () => now });
  const lookups = () => tools().filter((tool) => tool === 't3_project_list' || tool === 'orchestrator_capabilities').sort();
  await host.observe();
  assert.deepEqual(lookups(), ['orchestrator_capabilities', 't3_project_list']);
  state.projects[0].title = 'renamed';
  now += 30_000;
  assert.equal((await host.observe()).instances[0].workspace_label, 'app');
  assert.deepEqual(lookups(), []);
  now += 31_000;
  assert.equal((await host.observe()).instances[0].workspace_label, 'renamed');
  assert.deepEqual(lookups(), ['orchestrator_capabilities', 't3_project_list']);
  // a thread in a project made since, on a provider added since
  state.projects.push({ id: 'p9', title: 'new', workspaceRoot: '/home/alice/new' });
  state.providers.push({ providerInstanceId: 'opencode_work', driverKind: 'opencode' });
  state.threads.push(thread({ threadId: 't9', projectId: 'p9', title: 'First', providerInstanceId: 'opencode_work' }));
  const fresh = (await host.observe()).instances[1];
  assert.deepEqual([fresh.workspace_label, fresh.kind, fresh.profile], ['new', 'opencode', 'opencode_work']);
  assert.deepEqual(lookups(), ['orchestrator_capabilities', 't3_project_list']);
});

test('observe is all or nothing: a thread that cannot be read, or an answer that is not a list, fails the look', async (t) => {
  const state = world([t1(), t2()]);
  const { host } = await hostOn(t, state);
  const real = state.threads;
  // listed, then gone before it is read
  Object.defineProperty(state, 'threads', { configurable: true, get: () => { const now = real.slice(); real[1] = t2({ deleted: true }); return now; } });
  await assert.rejects(host.observe(), /t3_thread_read: Thread t2 is no longer available/);
  Object.defineProperty(state, 'threads', { configurable: true, value: real });
  assert.deepEqual((await host.observe()).instances.map((p) => p.id), ['t1']);
  const broken = adapter.hostOver({ call: async (tool) => (tool === 't3_thread_list' ? { threads: null } : {}) }, { settings: adapter.settings({ url: 'http://localhost:1' }), environmentId: 'env-1' });
  await assert.rejects(broken.observe(), /T3 Code t3_thread_list: unexpected answer/);
});

test('a missing or mismatched read is neither a new channel nor evidence of deletion', async () => {
  for (const reply of [null, t2({ archived: true })]) {
    const host = adapter.hostOver({ call: async (tool) => tool === 't3_thread_list' ? { threads: [] } : { thread: reply } },
      { settings: adapter.settings({ url: 'http://localhost:1' }), environmentId: 'env-1' });
    await assert.rejects(host.observe({ keep: ['t1'] }), /unexpected thread/);
    await assert.rejects(host.fate(['t1']), /unexpected thread/);
  }
});

test('fate: what the record says became of threads no longer listed', async (t) => {
  const { host } = await hostOn(t, world([
    t1({ settled: true, settledAt: '2026-10-06T13:00:00.000Z' }), t2({ archived: true }),
    thread({ threadId: 'gone', projectId: 'p1', deleted: true }), thread({ threadId: 'open', projectId: 'p1' }),
  ]));
  assert.deepEqual(await host.fate(['t1', 't2', 'gone', 'never-was', 'open']), { t1: 'settled', t2: 'archived', gone: 'deleted', 'never-was': 'deleted', open: null });
  assert.deepEqual(await host.fate([]), {});
  // an environment that does not answer says nothing of anyone
  const down = adapter.hostOver({ call: async () => { throw new Error('T3 Code does not answer'); } }, { settings: adapter.settings({ url: 'http://localhost:1' }), environmentId: 'env-1' });
  await assert.rejects(down.fate(['t1']), /does not answer/);
});

test('channel and linkValues: the thread as an address, and what a [links] template may name', async (t) => {
  const { host, s } = await hostOn(t, world([t1()]));
  const [inst] = (await host.observe()).instances;
  assert.deepEqual(host.channel(inst), { type: 't3-thread', config: { environment_id: 'env-1', url: s.url, thread_id: 't1' } });
  assert.deepEqual(host.linkValues(inst), { environment_id: 'env-1', thread_id: 't1', project_id: 'p1' });
  assert.deepEqual(Object.keys(host.linkValues(inst)).sort(), [...adapter.placeholders].sort());
  const own = await hostOn(t, world([t1()]), { settings: { home: '/home/alice/.t3-work' } });
  assert.equal(own.host.channel(inst).config.home, '/home/alice/.t3-work');
});

test('open: signed in, it is the environment of the sign-in and says T3\'s version', async (t) => {
  const state = world([t1()]);
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  const cfg = tmpConfig(t3.url), logs = [];
  writeCredential(cfg.host_credential_file, credentialFor(t3));
  const host = await adapter.open({ settings: cfg.host, cfg, log: (m) => logs.push(m) });
  assert.deepEqual([host.id, host.versions, host.where], ['env-1', { t3code: '0.1.13' }, `t3code=${t3.url} environment=env-1`]);
  assert.deepEqual(hostProblems(adapter, host), []);
  assert.deepEqual((await host.observe()).instances.map((p) => p.id), ['t1']);
  assert.deepEqual(logs, []);
});

test('open: without a sign-in, or with one that ran out, it says how to sign in', async (t) => {
  const t3 = await startFakeT3(() => world());
  t.after(t3.close);
  const cfg = tmpConfig(t3.url);
  await assert.rejects(adapter.open({ settings: cfg.host, cfg, log: () => {} }), new RegExp(`not signed in to ${t3.url}: run \`rostr-node login --config ${cfg.file}\``));
  writeCredential(cfg.host_credential_file, credentialFor(t3, { expires_at: '2026-01-01T00:00:00.000Z' }));
  await assert.rejects(adapter.open({ settings: cfg.host, cfg, log: () => {} }), /the sign-in to .* ran out on 2026-01-01T00:00:00.000Z: run `rostr-node login/);
});

test('open: the environment need not run; a sign-in about to run out is said once', async (t) => {
  const state = world([t1()]);
  const t3 = await startFakeT3(() => state);
  const cfg = tmpConfig(t3.url), logs = [];
  writeCredential(cfg.host_credential_file, credentialFor(t3, { expires_at: new Date(Date.now() + 3 * 24 * 3600_000).toISOString() }));
  await t3.close();
  const host = await adapter.open({ settings: cfg.host, cfg, log: (m) => logs.push(m) });
  assert.deepEqual([host.id, host.versions], ['env-1', {}]);
  await assert.rejects(host.observe(), /does not answer/);
  await assert.rejects(host.observe(), /does not answer/);
  assert.equal(logs.filter((m) => /runs out on .*: run `rostr-node login --config/.test(m)).length, 1);
  assert.equal(logs.filter((m) => /does not answer yet/.test(m)).length, 1);
});

test('open: a new sign-in applies to the running host; one taken away stops it', async (t) => {
  const state = world([t1()]);
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  const cfg = tmpConfig(t3.url);
  writeCredential(cfg.host_credential_file, credentialFor(t3, { access_token: 'revoked-in-t3' }));
  const host = await adapter.open({ settings: cfg.host, cfg, log: () => {} });
  await assert.rejects(host.observe(), (e) => e.code === 'unauthorized');
  await new Promise((r) => setTimeout(r, 20)); // a later write, by the file's own clock
  writeCredential(cfg.host_credential_file, credentialFor(t3));
  assert.deepEqual((await host.observe()).instances.map((p) => p.id), ['t1']);
  fs.rmSync(cfg.host_credential_file);
  await assert.rejects(host.observe(), new RegExp(`^Error: not signed in to ${t3.url}: run \`rostr-node login --config ${cfg.file}\`$`));
});

test('open: a sign-in to another environment at the same address ends the node, to start over as that one\'s', async (t) => {
  const state = world([t1()]);
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  const cfg = tmpConfig(t3.url), closed = [];
  writeCredential(cfg.host_credential_file, credentialFor(t3));
  const host = await adapter.open({ settings: cfg.host, cfg, log: () => {}, on: { closed: (why, failed) => closed.push([why, failed]) } });
  await host.observe();
  assert.deepEqual(closed, []);
  await new Promise((r) => setTimeout(r, 20));
  writeCredential(cfg.host_credential_file, credentialFor(t3, { environment_id: 'env-2' }));
  await host.observe().catch(() => {});
  assert.deepEqual(closed[0], [`${t3.url} is now environment env-2, no longer env-1`, true]);
});

test('login: the owner approves once; the sign-in is kept beside the config with the environment it is for', async (t) => {
  const state = world();
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  const cfg = tmpConfig(t3.url), said = [];
  const done = await adapter.login({ settings: cfg.host, cfg, input: new PassThrough(), say: (text) => { said.push(text); fetch(/^\s+(http\S+)$/m.exec(text)[1]); } });
  const kept = readCredential(cfg.host_credential_file);
  assert.deepEqual(kept, done);
  assert.deepEqual([kept.url, kept.environment_id, kept.scope], [t3.url, 'env-1', 'orchestration:read']);
  assert.equal(fs.statSync(cfg.host_credential_file).mode & 0o777, 0o600);
  assert.match(new URL(/^\s+(http\S+)$/m.exec(said[0])[1]).searchParams.get('client_id'), /./);
  // and the loop can start on it
  const host = await adapter.open({ settings: cfg.host, cfg, log: () => {} });
  assert.equal(host.id, 'env-1');
  // nothing is kept of a sign-in the owner refused
  const refused = tmpConfig(t3.url);
  state.deny = true;
  await assert.rejects(adapter.login({ settings: refused.host, cfg: refused, input: new PassThrough(), say: (text) => { fetch(/^\s+(http\S+)$/m.exec(text)[1]); } }), /not approved/);
  assert.equal(fs.existsSync(refused.host_credential_file), false);
});
