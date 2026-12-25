const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { startLoop } = require('./start');
const { startedAt } = require('./state');

const ROOT = path.join(__dirname, '..');
const AGENT = {
  id: '0192f1c4-0000-7000-8000-000000a3f9c2', space_slug: 'personal', name: 'cio', kind: 'claude', profile: 'cl', cwd: '/a',
  workspace_label: null, session_id: null, resume: true, relaunch_on_exit: true, enabled: true, channels: [],
};

// The scripted herdr CLI: every call goes to calls.log; the lists answer from replies.json (an empty herdr unless
// given); `workspace create` makes w1 with pane w1:p1, where whatever is run keeps running, never detected.
const HERDR = `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, 'calls.log'), args.join(' ') + '\\n');
if (args[0] === '--version') { console.log('herdr 0.8.2'); process.exit(0); }
const busy = { shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ pid: 2 }] };
const replies = {
  'workspace list': { workspaces: [] }, 'pane list': { panes: [] }, 'agent list': { agents: [] },
  'workspace create': { workspace: { workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p1' } }, 'pane process-info': { process_info: busy },
  ...JSON.parse(fs.readFileSync(path.join(__dirname, 'replies.json'), 'utf8')),
};
if (args[0] === 'pane' && args[1] === 'close') {
  replies['pane list'].panes = replies['pane list'].panes.filter(p => p.pane_id !== args[2]);
  replies['agent list'].agents = replies['agent list'].agents.filter(p => p.pane_id !== args[2]);
  fs.writeFileSync(path.join(__dirname, 'replies.json'), JSON.stringify(replies));
  console.log(JSON.stringify({ id: 'cli', result: {} }));
  process.exit(0);
}
const result = replies[args.slice(0, 2).join(' ')];
if (result) console.log(JSON.stringify({ id: 'cli', result }));
`;

// p: a program started with run(), whose output so far explains a timeout.
async function until(what, check, ms = 8_000, p = null) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}${p ? `; its output:\n${p.out()}` : ''}`);
}

// A throwaway computer in one temp dir: the scripted herdr (CLI and event socket), a rostr server (onHello(send):
// what it does when the node says hello; send(agents) pushes a desired state; server: false = unreachable), and a
// node's config and state with `cached` as its desired.json. The loops started here get only this environment,
// so nothing can reach a herdr or a server outside it.
async function sandbox(t, { cached = [], replies = {}, server = true, onHello = () => {}, toml = '', env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-loop-'));
  const state = path.join(dir, 'state'), sock = path.join(dir, 'config/herdr/herdr.sock');
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(dir, 'herdr.js'), HERDR);
  fs.writeFileSync(path.join(dir, 'replies.json'), JSON.stringify(replies));
  fs.writeFileSync(path.join(dir, 'calls.log'), '');
  fs.writeFileSync(path.join(dir, 'herdr'), `#!/bin/sh\nexec '${process.execPath}' '${dir}/herdr.js' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'node.token'), 'rostr_test\n');
  fs.writeFileSync(path.join(state, 'desired.json'), JSON.stringify({ revision: 1, agents: cached, bindings: {} }));

  const subscribers = new Set();
  const events = net.createServer((s) => {
    subscribers.add(s);
    s.on('error', () => {});
    s.once('data', () => s.write('{"id":"rostr-sub","result":{"type":"subscription_started"}}\n'));
  });
  await new Promise((r) => events.listen(sock, r));

  const frames = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const { port } = wss.address();
  wss.on('connection', (ws) => ws.on('message', (data) => {
    const frame = JSON.parse(data);
    frames.push(frame);
    if (frame.type === 'hello') onHello((agents, bindings = {}, rev = 2) => ws.send(JSON.stringify({ type: 'desired', revision: rev, agents, bindings })));
  }));
  if (!server) await new Promise((r) => wss.close(r)); // the port now refuses connections

  fs.writeFileSync(path.join(dir, 'node.toml'), `server = "http://127.0.0.1:${port}"\nnode_id = "n-1"\ntoken_file = "${dir}/node.token"\n`
    + `accepted_spaces = ["personal"]\n\n[host]\ntype = "herdr"\n\n[profiles.cl]\nargv = ["cl"]\n${toml}`);
  const boxEnv = {
    PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), ROSTR_NODE_CONFIG: path.join(dir, 'node.toml'),
    ROSTR_NODE_STATE: state, HERDR_BIN_PATH: path.join(dir, 'herdr'), ROSTR_DETECT_POLL_MS: '100', ...env,
  };

  const started = [];
  // Run one of rostr's programs on this computer. → { child, out(): its output so far, code: exit code once it ended }
  function run(file, ...args) {
    const child = spawn(process.execPath, [path.join(ROOT, file), ...args], { env: boxEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const p = { child, text: '', code: null, out: () => p.text };
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { p.text += d; });
    child.on('exit', (code, signal) => { p.code = code ?? signal; });
    started.push(child);
    return p;
  }
  const lock = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'loop.pid'), 'utf8')); } catch { return null; } };
  // Call fn with this computer's environment in this process (node/start.js reads process.env).
  async function within(fn) {
    const before = { ...process.env };
    for (const v of ['HERDR_SOCKET_PATH', 'ROSTR_NODE_SESSION', 'HERDR_PLUGIN_STATE_DIR']) delete process.env[v];
    Object.assign(process.env, boxEnv);
    try { return await fn(); } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
      Object.assign(process.env, before);
    }
  }
  t.after(async () => {
    const detached = lock()?.pid; // a loop node/start.js started here: detached, so a process group of its own
    for (const child of started) child.kill('SIGKILL');
    if (detached) try { process.kill(-detached, 'SIGKILL'); } catch { /* gone */ }
    // Nothing of this computer may still be writing when its directory is removed: the kills are waited for.
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await Promise.all(started.map((child) => (child.exitCode !== null || child.signalCode !== null ? null : new Promise((r) => child.once('exit', r)))));
    for (const end = Date.now() + 5_000; detached && alive(detached) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
    for (const s of subscribers) s.destroy();
    await new Promise((r) => events.close(r));
    if (server) await new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(r); });
    // A scripted herdr call that a killed loop had started still writes its line: each try empties the directory
    // anew (rmSync's own retries only repeat the last rmdir, which that line keeps failing).
    for (let attempt = 1; ; attempt += 1) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch (e) {
        if (e.code !== 'ENOTEMPTY' || attempt === 60) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  });
  return {
    dir, state, sock, frames, run, lock, within, config: path.join(dir, 'node.toml'),
    calls: () => fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean),
    emit: (event) => { for (const s of subscribers) s.write(`${JSON.stringify(event)}\n`); },
  };
}
const launches = (box) => box.calls().filter((c) => c.startsWith('workspace create') || c.startsWith('pane run'));

test('a "reconcile now" (SIGUSR1) that arrives while the loop is still starting never opens Node\'s debugger', () => {
  const script = `require(${JSON.stringify(path.join(__dirname, 'loop.js'))}); process.kill(process.pid, 'SIGUSR1'); setTimeout(() => {}, 300);`;
  const r = spawnSync(process.execPath, ['--inspect-port=0', '-e', script], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /Debugger listening/);
});

test('startup waits for the server\'s desired state: an agent retired while the computer was off is not launched from the cache', async (t) => {
  const box = await sandbox(t, { cached: [AGENT], onHello: (send) => setTimeout(() => send([]), 500) });
  const loop = box.run('node/loop.js');
  await until('a report', () => box.frames.some((f) => f.type === 'report'), 8_000, loop);
  assert.deepEqual(launches(box), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(box.state, 'desired.json'), 'utf8')).agents, []);
});

test('server unreachable: after the wait (ROSTR_DESIRED_WAIT_MS) the loop reconciles from its cached desired state', async (t) => {
  const box = await sandbox(t, { cached: [{ ...AGENT, cwd: __dirname }], server: false, env: { ROSTR_DESIRED_WAIT_MS: '1000' } });
  const loop = box.run('node/loop.js');
  await until('a launch from the cache', () => {
    const launched = launches(box);
    if (!/using the cached one/.test(loop.out())) assert.deepEqual(launched, [], 'nothing is launched while the server may still answer');
    return launched.includes("pane run w1:p1 'cl' '--continue'");
  }, 8_000, loop);
  assert.match(loop.out(), /no desired state from the server after 1 s: using the cached one \(revision 1\)/);
});

test('one loop per node: of two started at the same moment one exits; `rostr-node run` refuses while the other runs', async (t) => {
  const box = await sandbox(t);
  fs.writeFileSync(path.join(box.state, 'loop.pid'), JSON.stringify({ pid: 2147483647, config: box.config, started: 'long ago', since: 'stale' }));
  const pair = [box.run('node/loop.js', '--config', box.config), box.run('node/loop.js', '--config', box.config)];
  await until('one of the two loops to exit', () => pair.some((p) => p.code !== null));
  const [lost, won] = pair[0].code !== null ? pair : [pair[1], pair[0]];
  assert.equal(lost.code, 1);
  await until('the other to be up', () => /rostr-node up/.test(won.out()), 8_000, won);
  assert.deepEqual([box.lock().pid, box.lock().config], [won.child.pid, box.config]);
  assert.match(won.out(), new RegExp(`rostr-node up: node=n-1 server=\\S+ host=herdr herdr=${box.sock} session=default state=${box.state}\n`));
  const third = box.run('bin/rostr-node', 'run');
  await until('rostr-node run to exit', () => third.code !== null);
  assert.equal(third.code, 1);
  assert.match(third.out(), new RegExp(`rostr-node: a loop is already running \\(pid ${won.child.pid}, ${box.config}\\)`));
  assert.equal(won.code, null);
  won.child.kill('SIGTERM');
  await until('the loop to stop', () => won.code !== null);
  assert.equal(box.lock(), null); // it removes its lock as it exits
});

test('the startup hook never starts a second loop beside one that does not stop: that one is killed first', async (t) => {
  const box = await sandbox(t);
  // a loop of the previous herdr server, blocked in a call: SIGTERM does not end it
  const old = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000);"],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => old.kill('SIGKILL'));
  await new Promise((r) => old.stdout.once('data', r));
  fs.writeFileSync(path.join(box.state, 'loop.pid'), JSON.stringify({ pid: old.pid, config: box.config, started: startedAt(old.pid), since: 'x' }));
  const r = await box.within(() => startLoop({ config: box.config, replace: true, stopWaitMs: 300 }));
  await until('the old loop to be gone', () => old.signalCode !== null || old.exitCode !== null, 2_000);
  assert.equal(old.signalCode, 'SIGKILL'); // killed by startLoop, which starts the new loop only after that
  assert.notEqual(r.pid, old.pid);
  await until('the new loop to hold the lock', () => box.lock()?.pid === r.pid);
  // the reconcile action leaves a running loop alone
  assert.deepEqual(await box.within(() => startLoop({ config: box.config, replace: false })), { ...box.lock(), running: true });
});

test('loop.log over 5 MiB is set aside as loop.log.1 when a loop is started; a smaller one is appended to', async (t) => {
  const box = await sandbox(t);
  const log = path.join(box.state, 'loop.log');
  const stopLoop = async (pid) => { process.kill(pid, 'SIGTERM'); await until('the loop to stop', () => box.lock() === null); };
  fs.writeFileSync(log, 'earlier\n');
  let r = await box.within(() => startLoop({ config: box.config, replace: false }));
  await until('the loop to be up', () => /rostr-node up/.test(fs.readFileSync(log, 'utf8')));
  assert.match(fs.readFileSync(log, 'utf8'), /^earlier\n/);
  assert.ok(!fs.existsSync(`${log}.1`));
  await stopLoop(r.pid);
  fs.writeFileSync(`${log}.1`, 'an older one\n');
  fs.writeFileSync(log, Buffer.alloc(5 * 1024 * 1024 + 1, 'x'));
  r = await box.within(() => startLoop({ config: box.config, replace: false }));
  await until('the loop to be up', () => /rostr-node up/.test(fs.readFileSync(log, 'utf8')));
  assert.equal(fs.statSync(`${log}.1`).size, 5 * 1024 * 1024 + 1);
  assert.ok(fs.statSync(log).size < 100_000);
  await stopLoop(r.pid);
});

test('a state file that cannot be written when the server or herdr speaks is logged; the loop keeps running', async (t) => {
  const box = await sandbox(t, { onHello: (send) => send([]) });
  for (const f of ['desired.json.tmp', 'removed-paths.json.tmp']) fs.mkdirSync(path.join(box.state, f)); // writes of these now fail
  const loop = box.run('node/loop.js');
  await until('a report', () => box.frames.some((f) => f.type === 'report'), 8_000, loop);
  assert.match(loop.out(), /could not write desired\.json: /);
  box.emit({ event: 'worktree_removed', data: { workspace_id: 'w9', worktree: { path: '/home/alice/wt' } } });
  await until('the event to be handled', () => /worktree removed in herdr: \/home\/alice\/wt/.test(loop.out()), 8_000, loop);
  assert.match(loop.out(), /could not write removed-paths\.json: /);
  assert.equal(loop.code, null);
});

test('`rostr-node run` points the Buzz bridge at the herdr session it serves, whatever environment it was started from', async (t) => {
  const agent = { ...AGENT, channels: [{ id: 'c1', type: 'buzz', config: { identity: 'ops' }, ord: 0 }] };
  const box = await sandbox(t, {
    onHello: (send) => send([agent]),
    replies: {
      'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'cio' }] },
      'pane list': { panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 't1', cwd: '/a', agent: 'claude', agent_status: 'idle' }] },
      'agent list': { agents: [{ pane_id: 'w1:p1', workspace_id: 'w1', name: 'cio', agent: 'claude', agent_status: 'idle', cwd: '/a' }] },
    },
    toml: '\n[channels.buzz]\nbridge = "~/bridge"\nscope = false\n',
  });
  // a bridge that says which herdr it would talk to, and that it is attached
  fs.writeFileSync(path.join(box.dir, 'bridge'), `#!/bin/sh\necho "$1 $2 \${HERDR_SOCKET_PATH:-none}" >>'${box.dir}/bridge.log'\necho attached\n`, { mode: 0o755 });
  const loop = box.run('bin/rostr-node', 'run');
  const asked = () => { try { return fs.readFileSync(path.join(box.dir, 'bridge.log'), 'utf8').split('\n'); } catch { return []; } };
  await until('the bridge to be asked', () => asked().length > 1, 8_000, loop);
  assert.equal(asked()[0], `status w1:p1 ${box.sock}`);
});

test('offline startup never launches an expired cached agent, including one whose profile was removed', async (t) => {
  const expires_at = new Date(Date.now() - 1000).toISOString();
  const box = await sandbox(t, {
    cached: [{ ...AGENT, expires_at, profile: 'removed' }], server: false,
    env: { ROSTR_DESIRED_WAIT_MS: '10' },
  });
  const loop = box.run('node/loop.js');
  await until('durable expiry report', () => {
    try { return JSON.parse(fs.readFileSync(path.join(box.state, 'report.json'), 'utf8')).results.some((r) => r.type === 'expired'); }
    catch { return false; }
  }, 8000, loop);
  const result = JSON.parse(fs.readFileSync(path.join(box.state, 'report.json'), 'utf8')).results.find((r) => r.type === 'expired');
  assert.deepEqual(result.detail, { expires_at, instance_id: null });
  assert.equal(typeof result.seq, 'number');
  assert.deepEqual(launches(box), []);
});

test('offline cleanup closes only the expired worker, persists its intent, and survives restart without hand-close retirement or registration', async (t) => {
  const expires_at = new Date(Date.now() - 1000).toISOString();
  const expired = { ...AGENT, expires_at, session_id: 'S1', relaunch_on_exit: false };
  const box = await sandbox(t, {
    cached: [expired], server: false, env: { ROSTR_DESIRED_WAIT_MS: '10' },
    toml: '\n[register]\nspace = "personal"\nprofiles = { claude = "cl" }\n',
    replies: {
      'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'shared' }] },
      'pane list': { panes: [
        { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 't1', cwd: '/a', agent: 'claude' },
        { pane_id: 'w1:p2', workspace_id: 'w1', terminal_id: 't2', cwd: '/notes' },
      ] },
      'agent list': { agents: [
        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'cio', agent: 'claude', agent_status: 'working', cwd: '/a', agent_session: { value: 'S1' } },
      ] },
    },
  });
  const first = box.run('node/loop.js');
  await until('cleanup report', () => /expired .*expires_at/.test(first.out()), 8000, first);
  await until('persisted report', () => fs.existsSync(path.join(box.state, 'report.json')), 8000, first);
  assert.deepEqual(box.calls().filter((c) => c.startsWith('pane close')), ['pane close w1:p1']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(box.state, 'backoff.json'), 'utf8'))[AGENT.id].expiring,
    { expires_at, instance_id: 'w1:p1' });
  first.child.kill('SIGTERM');
  await until('first loop exit', () => first.code !== null, 8000, first);
  const second = box.run('node/loop.js');
  await until('restart expiry pass', () => /expired .*expires_at/.test(second.out()), 8000, second);
  assert.deepEqual(launches(box), []);
  assert.deepEqual(box.calls().filter((c) => c.startsWith('pane close')), ['pane close w1:p1']);
  assert.doesNotMatch(first.out() + second.out(), /closed by hand|retiring|agent changes:|launch_failed/);
  assert.ok(!fs.existsSync(path.join(box.state, 'ended.json')));
});

test('server-pushed rebind on the same node updates local binding and holds the old instance in released', async (t) => {
  let push;
  const box = await sandbox(t, {
    cached: [AGENT],
    toml: '\n[register]\nspace = "personal"\nprofiles = { claude = "cl" }\n',
    replies: {
      'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'cio' }] },
      'pane list': { panes: [
        { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 't1', cwd: '/a', agent: 'claude' },
        { pane_id: 'w1:p2', workspace_id: 'w1', terminal_id: 't2', cwd: '/a', agent: 'claude' },
      ] },
      'agent list': { agents: [
        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'cio', agent: 'claude', agent_status: 'idle', cwd: '/a', agent_session: { value: 'S1' } },
        { pane_id: 'w1:p2', workspace_id: 'w1', name: 'cio-2', agent: 'claude', agent_status: 'idle', cwd: '/a', agent_session: { value: 'S2' } },
      ] },
    },
    onHello: (send) => {
      push = send;
      send([{ ...AGENT, session_id: 'S1' }], { [AGENT.id]: { instance_id: 'w1:p1', uid: 't1' } }, 2);
    },
  });
  fs.writeFileSync(path.join(box.state, 'bindings.json'), JSON.stringify({ [AGENT.id]: { instance_id: 'w1:p1', uid: 't1' } }));
  const loop = box.run('node/loop.js');
  await until('initial report on w1:p1', () => box.frames.some((f) => f.type === 'report'
    && f.instances.some((i) => i.id === 'w1:p1' && i.agent_id === AGENT.id)), 8000, loop);

  // Server rebinds AGENT on the same node from w1:p1 -> w1:p2
  push([{ ...AGENT, revision: 3, session_id: 'S2' }], { [AGENT.id]: { instance_id: 'w1:p2', uid: 't2' } }, 3);
  await until('report switches binding to w1:p2', () => box.frames.some((f) => f.type === 'report'
    && f.revision === 3
    && f.instances.some((i) => i.id === 'w1:p2' && i.agent_id === AGENT.id)
    && f.instances.some((i) => i.id === 'w1:p1' && i.agent_id === null)), 8000, loop);

  const report3 = box.frames.find((f) => f.type === 'report' && f.revision === 3);
  assert.deepEqual(report3.agent_changes.filter((c) => c.op === 'register' && c.instance_id === 'w1:p1'), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(box.state, 'bindings.json'), 'utf8'))[AGENT.id].instance_id, 'w1:p2');
  assert.equal(JSON.parse(fs.readFileSync(path.join(box.state, 'released.json'), 'utf8'))['w1:p1'], 't1');
});

test('restart mid-rebind uses the new pane, not the previous local binding, queued session or close', async (t) => {
  const next = { ...AGENT, session_id: 'S2' };
  const bindings = { [AGENT.id]: { instance_id: 'w1:p2', uid: 't2' } };
  const box = await sandbox(t, {
    cached: [next], toml: '\n[register]\nspace = "personal"\nprofiles = { claude = "cl" }\n',
    replies: {
      'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'cio' }] },
      'pane list': { panes: [1, 2].map((n) => ({ pane_id: `w1:p${n}`, workspace_id: 'w1', terminal_id: `t${n}`, cwd: '/a', agent: 'claude' })) },
      'agent list': { agents: [1, 2].map((n) => ({ pane_id: `w1:p${n}`, workspace_id: 'w1', name: n === 2 ? 'cio' : 'old',
        agent: 'claude', agent_status: 'idle', cwd: '/a', agent_session: { value: `S${n}` } })) },
    },
    onHello: (send) => send([next], bindings, 3),
  });
  const save = (name, data) => fs.writeFileSync(path.join(box.state, name), JSON.stringify(data));
  save('desired.json', { revision: 3, agents: [next], bindings });
  save('bindings.json', { [AGENT.id]: { instance_id: 'w1:p1', uid: 't1' } });
  save('report.json', { sessions: { [AGENT.id]: 'S1' }, results: [], usage: {} });
  save('ended.json', { [AGENT.id]: { instance_id: 'w1:p1', cause: 'owner', reason: 'closed' } });
  const loop = box.run('node/loop.js');
  await until('report', () => box.frames.some((f) => f.type === 'report'), 8000, loop);
  const frame = box.frames.find((f) => f.type === 'report');
  assert.deepEqual(frame.instances.map((i) => [i.id, i.agent_id]), [['w1:p1', null], ['w1:p2', AGENT.id]]);
  assert.deepEqual(frame.sessions, []);
  assert.deepEqual(frame.agent_changes, []);
  assert.deepEqual(launches(box), []);
});

test('server-pushed rebind on the same node clears watched end state so closing the old pane never retires the rebound agent', async (t) => {
  let push;
  const box = await sandbox(t, {
    cached: [AGENT],
    env: { ROSTR_IDLE_PASS_MS: '150' },
    replies: {
      'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'cio' }] },
      'pane list': { panes: [
        { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 't1', cwd: '/a', agent: 'claude' },
        { pane_id: 'w1:p2', workspace_id: 'w1', terminal_id: 't2', cwd: '/a', agent: 'claude' },
      ] },
      'agent list': { agents: [
        { pane_id: 'w1:p1', workspace_id: 'w1', name: 'cio', agent: 'claude', agent_status: 'idle', cwd: '/a', agent_session: { value: 'S1' } },
        { pane_id: 'w1:p2', workspace_id: 'w1', name: 'cio-2', agent: 'claude', agent_status: 'idle', cwd: '/a', agent_session: { value: 'S2' } },
      ] },
    },
    onHello: (send) => {
      push = send;
      send([{ ...AGENT, session_id: 'S1' }], { [AGENT.id]: { instance_id: 'w1:p1', uid: 't1' } }, 2);
    },
  });
  fs.writeFileSync(path.join(box.state, 'bindings.json'), JSON.stringify({ [AGENT.id]: { instance_id: 'w1:p1', uid: 't1' } }));
  const loop = box.run('node/loop.js');
  await until('initial report watching w1:p1', () => box.frames.some((f) => f.type === 'report'
    && f.instances.some((i) => i.id === 'w1:p1' && i.agent_id === AGENT.id)), 8000, loop);

  // Close the old pane w1:p1 at the same moment the server rebinds AGENT onto w1:p2
  fs.writeFileSync(path.join(box.dir, 'replies.json'), JSON.stringify({
    'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'cio' }] },
    'pane list': { panes: [{ pane_id: 'w1:p2', workspace_id: 'w1', terminal_id: 't2', cwd: '/a', agent: 'claude' }] },
    'agent list': { agents: [{ pane_id: 'w1:p2', workspace_id: 'w1', name: 'cio-2', agent: 'claude', agent_status: 'idle', cwd: '/a', agent_session: { value: 'S2' } }] },
  }));
  push([{ ...AGENT, revision: 3, session_id: 'S2' }], { [AGENT.id]: { instance_id: 'w1:p2', uid: 't2' } }, 3);
  await until('report switches binding to w1:p2 after w1:p1 disappears', () => box.frames.some((f) => f.type === 'report'
    && f.revision === 3
    && f.instances.some((i) => i.id === 'w1:p2' && i.agent_id === AGENT.id)), 8000, loop);
  // Wait briefly for a subsequent pass to verify no hand-close retirement was armed for w1:p1
  const before = box.frames.filter((f) => f.type === 'report' && f.revision === 3).length;
  await until('a follow-up pass on w1:p2', () => box.frames.filter((f) => f.type === 'report' && f.revision === 3).length >= before + 2, 8000, loop);
  assert.deepEqual(box.frames.filter((f) => f.type === 'report' && f.revision === 3).flatMap((f) => f.agent_changes), []);
  assert.doesNotMatch(loop.out(), /closed by hand/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(box.state, 'bindings.json'), 'utf8'))[AGENT.id].instance_id, 'w1:p2');
});

test('[[limits]]: what a tool says goes out as soon as it is read, not with the next idle pass; without [[limits]] no report mentions limits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'usage.js'), go = path.join(dir, 'go');
  fs.writeFileSync(script, `const wait = setInterval(() => {
  if (!require('node:fs').existsSync(${JSON.stringify(go)})) return;
  clearInterval(wait);
  console.log(JSON.stringify({ reports: [{ provider: 'anthropic', limits: [{ id: 'w', amount: { usedFraction: 0.5 } }] }] }));
}, 20);`);
  const env = { ROSTR_IDLE_PASS_MS: '600000' };
  const box = await sandbox(t, { env, onHello: (send) => send([]), toml: `[[limits]]\nread = "omp"\nargv = ${JSON.stringify([process.execPath, script])}\n` });
  const loop = box.run('node/loop.js');
  const reports = () => box.frames.filter((f) => f.type === 'report');
  await until('a pass that did not wait for the command', () => reports().length > 0, 8_000, loop);
  assert.ok(reports().every((f) => !('limits' in f)));
  fs.writeFileSync(go, '');
  await until('the limits', () => reports().at(-1).limits, 8_000, loop);
  assert.deepEqual(reports().at(-1).limits.map((a) => [a.provider, a.state, a.windows[0].used_percent]), [['anthropic', 'ok', 50]]);
  const plain = await sandbox(t, { onHello: (send) => send([]) });
  const other = plain.run('node/loop.js');
  await until('a report', () => plain.frames.some((f) => f.type === 'report'), 8_000, other);
  assert.ok(plain.frames.every((f) => !('limits' in f)));
});
