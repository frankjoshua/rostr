'use strict';
// The engine's loop on a T3 Code node, from its config file to the frames it sends: a fake environment
// (test/harness/bin/fake-t3) and a stand-in rostr server in this process, the loop as its own program.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { startFakeT3, thread } = require('../../../test/harness/bin/fake-t3');

const BIN = path.join(__dirname, '../../../bin/rostr-node');
const AGENT_1 = '0192f1c4-0000-7000-8000-0000000000a1';

async function until(what, check, loop, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}; the loop's output:\n${loop.out()}`);
}

// One computer: a T3 environment showing `state`, a rostr server that records every frame (send(desired) pushes a
// desired state to the node), and a signed-in node whose every idle pass comes 150 ms after the last.
async function sandbox(t, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-t3-loop-'));
  let t3 = await startFakeT3(() => state);
  const port = Number(new URL(t3.url).port);
  const frames = [];
  let socket = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  wss.on('connection', (ws) => { socket = ws; ws.on('message', (data) => frames.push(JSON.parse(data))); });
  const file = path.join(dir, 'node.t3.toml');
  fs.writeFileSync(file, `server = "http://127.0.0.1:${wss.address().port}"\nnode_id = "n-t3"\naccepted_spaces = ["work"]\n\n`
    + `[host]\ntype = "t3code"\nurl = "${t3.url}"\n\n[register]\nspace = "work"\n\n[links]\nopen = "https://t3.example.net/{environment_id}/{thread_id}?project={project_id}"\n`);
  fs.writeFileSync(path.join(dir, 'node.t3.token'), 'rostr_test\n');
  const signIn = () => fs.writeFileSync(path.join(dir, 'node.t3.host.json'), JSON.stringify({ url: t3.url, access_token: t3.grant(), scope: 'orchestration:read',
    obtained_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(), environment_id: state.environmentId }));
  signIn();
  const stateDir = path.join(dir, 'state');
  const child = spawn(process.execPath, [BIN, 'run', '--config', file], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: dir, ROSTR_NODE_STATE: stateDir, ROSTR_IDLE_PASS_MS: '150', ROSTR_DESIRED_WAIT_MS: '10000' } });
  const loop = { child, text: '', code: null, out: () => loop.text };
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { loop.text += d; });
  child.on('exit', (code, signal) => { loop.code = code ?? signal; });
  t.after(async () => {
    child.kill('SIGKILL');
    if (loop.code === null) await new Promise((r) => child.once('exit', r)); // it writes its state until it is gone
    await t3.close();
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => wss.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const reports = () => frames.filter((f) => f.type === 'report');
  return {
    dir, loop, frames, reports, stateDir, url: t3.url,
    send: (desired) => socket.send(JSON.stringify({ type: 'desired', agents: [], bindings: {}, ...desired })),
    // the next report built after this call (one may be on its way already)
    next: async (what, check = () => true) => {
      const from = reports().length + 1;
      await until(what, () => reports().slice(from).some(check), loop);
      return reports().slice(from).find(check);
    },
    stopT3: () => t3.close(),
    startT3: async () => { t3 = await startFakeT3(() => state, { port }); signIn(); },
    readState: (name) => JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8')),
  };
}

const world = (threads) => ({
  environmentId: 'env-1', version: '0.1.13', projects: [{ id: 'p1', title: 'app', workspaceRoot: '/home/alice/app' }],
  providers: [{ providerInstanceId: 'codex', driverKind: 'codex' }], threads,
});
const agentRow = (over = {}) => ({
  id: AGENT_1, space_slug: 'work', name: 'Fix the build', kind: 'codex', profile: 'codex', cwd: '/home/alice/app', workspace_label: 'app',
  session_id: 't1', resume: true, relaunch_on_exit: false, enabled: true, reports_to: null, channels: [], ...over,
});

test('a T3 Code node: threads are registered as agents, follow their titles, and are retired when their owner settles them', async (t) => {
  const state = world([thread({ threadId: 't1', projectId: 'p1', title: 'Fix the build', status: 'running', link: 'https://t3.example.net/threads/env-1/t1' })]);
  const box = await sandbox(t, state);
  await until('the hello', () => box.frames.some((f) => f.type === 'hello'), box.loop);
  const hello = box.frames.find((f) => f.type === 'hello');
  assert.deepEqual([hello.host, hello.channel_types, hello.versions.t3code, hello.profiles],
    [{ type: 't3code', id: 'env-1', can: [], describes: 'host', durable: true, reads: ['model'] }, ['t3-thread'], '0.1.13', []]);
  assert.match(box.loop.out(), /rostr-node up: node=n-t3 server=\S+ host=t3code t3code=http:\/\/localhost:\d+ environment=env-1 state=/);

  // nothing registered yet: the thread is an instance with no agent, and the node asks for one
  box.send({ revision: 1 });
  const first = await box.next('a report with the thread', (f) => f.instances.length === 1);
  assert.deepEqual(first.instances[0], {
    id: 't1', uid: null, kind: 'codex', name: 'Fix the build', cwd: '/home/alice/app', profile: 'codex', status: 'working', session_id: 't1',
    workspace_label: 'app', focused: null, tokens: [{ source: 't3-thread', name: 'mode', text: 'full-access' }], agent_id: null,
    inference: { model: { id: 'gpt-example', provider: 'codex', source: 't3-thread', reported_at: '2026-10-06T12:00:00.000Z' }, effort: null },
    links: { web: 'https://t3.example.net/threads/env-1/t1', open: 'https://t3.example.net/env-1/t1?project=p1' },
  });
  assert.deepEqual(first.agent_changes, [{ op: 'register', instance_id: 't1', name: 'Fix the build', space: 'work', kind: 'codex', cwd: '/home/alice/app',
    profile: 'codex', workspace_label: 'app', session_id: 't1', reports_to: null }]);
  assert.deepEqual(first.channels, []);

  // the server made the agent and bound it: the thread is its channel, nothing is left to ask
  box.send({ revision: 2, agents: [agentRow()], bindings: { [AGENT_1]: { instance_id: 't1', uid: null } } });
  const bound = await box.next('the agent on its thread', (f) => f.instances[0]?.agent_id === AGENT_1);
  assert.deepEqual(bound.agent_changes, []);
  assert.deepEqual(bound.channels, [{ agent_id: AGENT_1, type: 't3-thread', source: 'observed', label: 'Fix the build',
    config: { environment_id: 'env-1', url: box.url, thread_id: 't1' },
    display: { text: 'T3 Code thread “Fix the build” (t1) on ' + os.hostname().split('.')[0], commands: { prompt: ['t3', 'thread', 'send', 't1', '<text>'], read: ['t3', 'thread', 'show', 't1'] } } }]);
  assert.deepEqual(box.readState('bindings.json'), { [AGENT_1]: { instance_id: 't1' } });

  // T3 names the thread after its first turn, and the run ends: the agent follows
  state.threads[0] = thread({ ...state.threads[0], title: 'Fix the flaky build', status: 'completed', updatedAt: '2026-10-06T12:10:00.000Z' });
  const renamed = await box.next('the new title', (f) => f.instances[0]?.name === 'Fix the flaky build');
  assert.deepEqual(renamed.agent_changes, [{ op: 'describe', agent_id: AGENT_1, name: 'Fix the flaky build' }]);
  assert.deepEqual([renamed.instances[0].status, renamed.channels[0].label], ['done', 'Fix the flaky build']);
  box.send({ revision: 3, agents: [agentRow({ name: 'Fix the flaky build' })], bindings: { [AGENT_1]: { instance_id: 't1', uid: null } } });
  await box.next('the agent described', (f) => f.revision === 3 && f.agent_changes.length === 0);

  // its owner settles the thread: the record says so, and the agent is retired for that
  state.threads[0] = thread({ ...state.threads[0], settled: true, settledAt: '2026-10-06T12:20:00.000Z' });
  const settled = await box.next('the retirement', (f) => f.agent_changes.some((c) => c.op === 'retire'));
  assert.deepEqual(settled.agent_changes, [{ op: 'retire', agent_id: AGENT_1, cause: 'owner', reason: 'settled', instance_id: 't1' }]);
  assert.deepEqual(settled.instances, []);
  const ended = box.readState('ended.json')[AGENT_1];
  assert.deepEqual([ended.instance_id, ended.cause, ended.reason], ['t1', 'owner', 'settled']);
  assert.match(box.loop.out(), new RegExp(`t1 settled in the host: retiring agent ${AGENT_1}`));
  assert.equal(box.loop.code, null);
});

test('a T3 Code node: a persistent agent (relaunch_on_exit true) keeps its binding and channel when its thread is settled, and retires only if archived or deleted', async (t) => {
  const AGENT_2 = '0192f1c4-0000-7000-8000-0000000000a2';
  const state = world([
    thread({ threadId: 't-standing', projectId: 'p1', title: 'Standing agent', status: 'completed', link: 'https://t3.example.net/threads/env-1/t-standing' }),
    thread({ threadId: 't-worker', projectId: 'p1', title: 'One-off worker', status: 'completed', link: 'https://t3.example.net/threads/env-1/t-worker' }),
  ]);
  const box = await sandbox(t, state);
  await until('the hello', () => box.frames.some((f) => f.type === 'hello'), box.loop);
  box.send({
    revision: 2,
    agents: [
      agentRow({ id: AGENT_1, name: 'Standing agent', session_id: 't-standing', relaunch_on_exit: true }),
      agentRow({ id: AGENT_2, name: 'One-off worker', session_id: 't-worker', relaunch_on_exit: false }),
    ],
    bindings: {
      [AGENT_1]: { instance_id: 't-standing', uid: null },
      [AGENT_2]: { instance_id: 't-worker', uid: null },
    },
  });
  await box.next('both agents bound', (f) => f.instances.filter((i) => i.agent_id).length === 2);

  // both threads settle (e.g. PR merge / idle settle / sidebar tidy):
  // the worker retires as before; the standing agent stays bound with a live t3-thread channel
  state.threads[0] = thread({ ...state.threads[0], settled: true, settledAt: '2026-10-06T12:20:00.000Z' });
  state.threads[1] = thread({ ...state.threads[1], settled: true, settledAt: '2026-10-06T12:20:00.000Z' });
  const settled = await box.next('worker retired while standing stays bound',
    (f) => f.agent_changes.some((c) => c.op === 'retire' && c.agent_id === AGENT_2));
  assert.deepEqual(settled.agent_changes, [{ op: 'retire', agent_id: AGENT_2, cause: 'owner', reason: 'settled', instance_id: 't-worker' }]);
  assert.deepEqual(settled.instances.map((i) => [i.id, i.agent_id, i.status]), [['t-standing', AGENT_1, 'idle']]);
  assert.ok(settled.instances[0].tokens.some((tok) => tok.name === 'settled'));
  assert.equal(settled.channels.length, 1);
  assert.equal(settled.channels[0].agent_id, AGENT_1);
  assert.equal(settled.channels[0].type, 't3-thread');
  assert.equal(settled.channels[0].config.thread_id, 't-standing');
  assert.equal(box.readState('ended.json')[AGENT_1], undefined);

  // sending a wake reactivates the thread: status moves back to working and settled token clears
  box.send({ revision: 3, agents: [agentRow({ id: AGENT_1, name: 'Standing agent', session_id: 't-standing', relaunch_on_exit: true })],
    bindings: { [AGENT_1]: { instance_id: 't-standing', uid: null } } });
  state.threads[0] = thread({ ...state.threads[0], settled: false, settledAt: null, status: 'running', updatedAt: '2026-10-06T12:25:00.000Z' });
  const woken = await box.next('standing agent woken', (f) => f.instances[0]?.status === 'working');
  assert.equal(woken.instances[0].agent_id, AGENT_1);
  assert.equal(woken.instances[0].tokens.some((tok) => tok.name === 'settled'), false);

  // archiving the standing agent's thread still retires it
  state.threads[0] = thread({ ...state.threads[0], settled: true, archived: true });
  const archived = await box.next('standing agent archived', (f) => f.agent_changes.some((c) => c.op === 'retire' && c.agent_id === AGENT_1));
  assert.deepEqual(archived.agent_changes, [{ op: 'retire', agent_id: AGENT_1, cause: 'owner', reason: 'archived', instance_id: 't-standing' }]);
});

test('a persistent thread can confirm deletion from its session when neither binding cache survived', async (t) => {
  const box = await sandbox(t, world([]));
  await until('the hello', () => box.frames.some((f) => f.type === 'hello'), box.loop);
  box.send({ revision: 4, agents: [agentRow({ relaunch_on_exit: true })] });
  const report = await box.next('deletion confirmed by the host', (f) => f.agent_changes.some((c) => c.op === 'retire'));
  assert.deepEqual(report.agent_changes, [{ op: 'retire', agent_id: AGENT_1, cause: 'owner', reason: 'deleted', instance_id: 't1' }]);
});

test('a released settled thread survives a cold start for rollback, without registering again on wake', async (t) => {
  const state = world([thread({ threadId: 't1', projectId: 'p1', title: 'Fix the build', status: 'completed', settled: true })]);
  const box = await sandbox(t, state);
  await until('the hello', () => box.frames.some((f) => f.type === 'hello'), box.loop);
  box.send({ revision: 4, released: { t1: null } });
  const held = await box.next('unbound settled thread', (f) => f.instances[0]?.id === 't1');
  assert.equal(held.instances[0].agent_id, null);
  assert.deepEqual(held.channels, []);
  assert.deepEqual(held.agent_changes, []);
  state.threads[0] = thread({ ...state.threads[0], settled: false, status: 'running' });
  const working = await box.next('a wake on the old thread', (f) => f.instances[0]?.status === 'working');
  assert.deepEqual(working.agent_changes, []);

  state.threads[0] = thread({ ...state.threads[0], settled: true, status: 'completed' });
  box.send({ revision: 5, agents: [agentRow({ relaunch_on_exit: true })], bindings: { [AGENT_1]: { instance_id: 't1' } } });
  const back = await box.next('live channel on return', (f) => f.revision === 5 && f.instances[0]?.agent_id === AGENT_1);
  assert.equal(back.channels[0].config.thread_id, 't1');
  assert.deepEqual(back.agent_changes, []);
  assert.deepEqual(box.readState('released.json'), {});
  state.threads.length = 0;
  const deleted = await box.next('deletion', (f) => f.agent_changes.some((c) => c.reason === 'deleted'));
  assert.equal(deleted.agent_changes[0].agent_id, AGENT_1);
});

test('a T3 Code node while T3 is not running: no report says its threads are gone, the failure is logged once, and it carries on when T3 is back', async (t) => {
  const state = world([thread({ threadId: 't1', projectId: 'p1', title: 'Fix the build' })]);
  const box = await sandbox(t, state);
  await until('the hello', () => box.frames.some((f) => f.type === 'hello'), box.loop);
  box.send({ revision: 2, agents: [agentRow()], bindings: { [AGENT_1]: { instance_id: 't1', uid: null } } });
  await box.next('the agent on its thread', (f) => f.instances[0]?.agent_id === AGENT_1);

  await box.stopT3();
  await until('a failed pass', () => /pass \(\w+\) failed: .*does not answer/.test(box.loop.out()), box.loop);
  const sent = box.reports().length;
  await new Promise((r) => setTimeout(r, 1_000)); // several idle passes
  assert.ok(box.reports().length <= sent + 1, 'no report is built from an environment that does not answer');
  assert.equal(box.loop.out().match(/pass \(\w+\) failed/g).length, 1);
  assert.equal(fs.existsSync(path.join(box.stateDir, 'ended.json')) ? Object.keys(box.readState('ended.json')).length : 0, 0);

  await box.startT3();
  const back = await box.next('a report again', (f) => f.instances[0]?.agent_id === AGENT_1);
  assert.deepEqual(back.agent_changes, []);
  assert.match(box.loop.out(), /passes work again \(\d+ failed\)/);
  assert.equal(box.loop.code, null);
});

test('a T3 Code node that is not signed in does not start, and says how to sign in', async (t) => {
  const state = world([]);
  const box = await sandbox(t, state);
  await until('the loop up', () => /rostr-node up/.test(box.loop.out()), box.loop);
  box.loop.child.kill('SIGTERM');
  await until('the loop to stop', () => box.loop.code !== null, box.loop);
  fs.rmSync(path.join(box.dir, 'node.t3.host.json'));
  const again = spawn(process.execPath, [BIN, 'run', '--config', path.join(box.dir, 'node.t3.toml')], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: box.dir, ROSTR_NODE_STATE: box.stateDir } });
  let text = '';
  again.stderr.on('data', (d) => { text += d; });
  const code = await new Promise((r) => again.on('exit', r));
  assert.equal(code, 1);
  assert.match(text, /rostr-node: not signed in to http:\/\/localhost:\d+: run `rostr-node login --config .*node\.t3\.toml`/);
});
