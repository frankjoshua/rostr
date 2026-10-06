const test = require('node:test');
const assert = require('node:assert/strict');
const buzz = require('./buzz');

const HOME = '/home/u';
const PANE = 'w6J:p1';
const MARKS = `${HOME}/.local/state/herdr/plugins/herdr-buzz`;
const MARK = `${MARKS}/w6J_p1`;
const BRIDGE = `${HOME}/herdr-buzz/bin/bridge`;
const ID_FILE = `${HOME}/.config/buzz-acp/agents/CTO.env`;
const HERDR_BUZZ = `${HOME}/herdr-buzz/bin/herdr-buzz`;
const NPUB = 'npub1sg6plzptd64u62a878hep2kev88swjh3tw00gjsfl8f237lmu63q0uf63m';
// /proc/<pid>/cmdline as sys.cmdline returns it: every argv word followed by a space.
const bridgeCmd = (pane) => `${HERDR_BUZZ} CTO ${pane} chan-1 `;
const TAIL = ['env', `HERDR_PLUGIN_STATE_DIR=${MARKS}`, 'BUZZ_AGENT_NAME=CTO', `PATH=${HOME}/.local/bin:/usr/bin`, BRIDGE, 'attach', PANE];

// Fake sys: files and processes are plain objects; every call is logged in order.
// Defaults: the node runs in herdr.service's cgroup (the startup hook starts it from the herdr server),
// and `bridge attach` starts pid 5151 on the pane and writes the mark.
const CGROUP = '/proc/self/cgroup';
const IN_UNIT = (unit) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`;
function fakeSys({ files: given = {}, procs = {}, attach } = {}) {
  const files = { [CGROUP]: IN_UNIT('herdr.service'), ...given };
  const log = [];
  const startBridge = () => { files[MARK] = '5151\n'; procs[5151] = bridgeCmd(PANE); return { status: 0, stdout: '', stderr: '' }; };
  const sys = {
    env: { HOME, PATH: '/usr/bin' },
    now: () => 1_700_000_000_999,
    readFile: (p) => (p in files ? files[p] : null),
    exists: (p) => p in files,
    writeFile: (p, text) => { log.push(['write', p, text]); files[p] = text; },
    pidAlive: (pid) => pid in procs,
    cmdline: (pid) => procs[pid] ?? null,
    listDir: (dir) => Object.keys(files).filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1)),
    run: (argv) => {
      log.push(['run', argv]);
      if (argv.includes('attach')) return (attach || startBridge)();
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  return { sys, log, files, procs };
}
const ctx = (sys, o = {}) => ({
  agent: { id: 'id-cto' }, instance: { pane_id: PANE, workspace_id: 'w6J' }, herdrName: 'cto',
  config: { identity: 'CTO' }, settings: { bridge: '~/herdr-buzz/bin/bridge' }, node: { name: 'workstation', ssh_target: null }, sys, ...o,
});
const runs = (log) => log.filter((e) => e[0] === 'run').map((e) => e[1]);
const PINNED = { [ID_FILE]: 'BUZZ_PUBLIC_KEY=abc\nBUZZ_CHANNEL=chan-1\n' };

test('buzz is a configured channel type with status, attach and detach', () => {
  assert.equal(buzz.id, 'buzz');
  assert.equal(buzz.version, 1);
  assert.equal(buzz.source, 'configured');
  for (const f of ['status', 'attach', 'detach']) assert.equal(typeof buzz[f], 'function');
});

test('validate: identity is required, 1-64 of A-Z a-z 0-9 . _ -', () => {
  for (const identity of ['CTO', 'ops', 'a.b_c-1', 'x'.repeat(64)]) assert.doesNotThrow(() => buzz.validate({ identity }), identity);
  for (const identity of [undefined, '', 'x'.repeat(65), 'a/b', '../x', 'has space', 7]) {
    assert.throws(() => buzz.validate({ identity }), /identity/, String(identity));
  }
});

test('validate: npub, relay and channel are optional non-empty strings', () => {
  assert.doesNotThrow(() => buzz.validate({ identity: 'CTO', npub: NPUB, relay: 'wss://buzz.example', channel: 'chan-1' }));
  assert.doesNotThrow(() => buzz.validate({ identity: 'CTO', npub: null, relay: null, channel: null }));
  for (const f of ['npub', 'relay', 'channel']) {
    assert.throws(() => buzz.validate({ identity: 'CTO', [f]: '' }), new RegExp(f));
    assert.throws(() => buzz.validate({ identity: 'CTO', [f]: 5 }), new RegExp(f));
  }
});

test('validate: rejects non-objects', () => {
  for (const bad of [null, 'CTO', [], 42]) assert.throws(() => buzz.validate(bad), /must be an object/);
});

test('display: #identity, plus (npub) and on relay when set', () => {
  assert.deepEqual(buzz.display({ identity: 'CTO' }, {}), { text: 'Buzz #CTO' });
  assert.deepEqual(buzz.display({ identity: 'CTO', npub: NPUB }, {}), { text: `Buzz #CTO (${NPUB})` });
  assert.deepEqual(buzz.display({ identity: 'CTO', relay: 'wss://buzz.example' }, {}), { text: 'Buzz #CTO on wss://buzz.example' });
  assert.deepEqual(buzz.display({ identity: 'CTO', npub: NPUB, relay: 'wss://buzz.example', channel: 'chan-1' }, {}),
    { text: `Buzz #CTO (${NPUB}) on wss://buzz.example` });
});

test('status: no mark, an empty mark or a non-pid mark → detached', () => {
  assert.equal(buzz.status(ctx(fakeSys().sys)), 'detached');
  for (const mark of ['', '\n', '0', 'w1:p9', '-1']) {
    assert.equal(buzz.status(ctx(fakeSys({ files: { [MARK]: mark }, procs: { 0: bridgeCmd(PANE) } }).sys)), 'detached', mark);
  }
});

test('status: mark pid dead → detached', () => {
  assert.equal(buzz.status(ctx(fakeSys({ files: { [MARK]: '4242\n' } }).sys)), 'detached');
});

test('status: mark pid alive but another process (pid reused) → detached', () => {
  const other = { [MARK]: '4242\n' };
  assert.equal(buzz.status(ctx(fakeSys({ files: other, procs: { 4242: '/usr/bin/sleep 100 ' } }).sys)), 'detached');
  // names the pane but is not a bridge
  assert.equal(buzz.status(ctx(fakeSys({ files: other, procs: { 4242: `vim ${PANE} ` } }).sys)), 'detached');
});

test("status: mark pid alive and this pane's bridge → attached (space, comma and buzz-acp forms)", () => {
  const files = { [MARK]: '4242\n' };
  assert.equal(buzz.status(ctx(fakeSys({ files, procs: { 4242: bridgeCmd(PANE) } }).sys)), 'attached');
  assert.equal(buzz.status(ctx(fakeSys({ files, procs: { 4242: bridgeCmd(`w1:p2,${PANE}`) } }).sys)), 'attached');
  assert.equal(buzz.status(ctx(fakeSys({ files, procs: { 4242: `node /opt/buzz-acp/main.js ${PANE} ` } }).sys)), 'attached');
});

test("status: w6J:p1 does not match a bridge for w6J:p12", () => {
  const files = { [MARK]: '4242\n' };
  assert.equal(buzz.status(ctx(fakeSys({ files, procs: { 4242: bridgeCmd('w6J:p12') } }).sys)), 'detached');
  assert.equal(buzz.status(ctx(fakeSys({ files, procs: { 4242: bridgeCmd('w1:p2,w6J:p12') } }).sys)), 'detached');
});

test('settings: bridge, identities and marks are read from node.toml, ~ expands to HOME', () => {
  const settings = { bridge: '~/bb/bridge', identities: '~/ids', marks: '/var/marks' };
  const f = fakeSys({ files: { [`${HOME}/ids/CTO.env`]: 'BUZZ_CHANNEL=c\n' } });
  f.sys.run = (argv) => {
    f.log.push(['run', argv]);
    if (argv.includes('attach')) { f.files['/var/marks/w6J_p1'] = '77'; f.procs[77] = bridgeCmd(PANE); }
    return { status: 0, stdout: '', stderr: '' };
  };
  assert.deepEqual(buzz.attach(ctx(f.sys, { settings: { ...settings, scope: false } })), { state: 'attached' });
  assert.deepEqual(runs(f.log), [['env', 'HERDR_PLUGIN_STATE_DIR=/var/marks', 'BUZZ_AGENT_NAME=CTO', `PATH=${HOME}/.local/bin:/usr/bin`, `${HOME}/bb/bridge`, 'attach', PANE]]);
  assert.equal(buzz.status(ctx(f.sys, { settings })), 'attached');
});

test('attach: already attached → attached, nothing run', () => {
  const f = fakeSys({ files: { ...PINNED, [MARK]: '4242' }, procs: { 4242: bridgeCmd(PANE) } });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.deepEqual(f.log, []);
});

test('attach: identity file missing or not pinned to a channel → failed, nothing run', () => {
  const missing = fakeSys();
  assert.deepEqual(buzz.attach(ctx(missing.sys)), { state: 'failed', reason: `no pinned Buzz identity ${ID_FILE}` });
  const unpinned = fakeSys({ files: { [ID_FILE]: 'BUZZ_PUBLIC_KEY=abc\n# BUZZ_CHANNEL=x\n' } });
  assert.deepEqual(buzz.attach(ctx(unpinned.sys)), { state: 'failed', reason: `no pinned Buzz identity ${ID_FILE}` });
  assert.deepEqual([...missing.log, ...unpinned.log], []);
});

test("attach: a live mark pid that isn't this pane's bridge is truncated before attaching", () => {
  const f = fakeSys({ files: { ...PINNED, [MARK]: '4242\n' }, procs: { 4242: '/usr/bin/sleep 100 ' } });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.deepEqual(f.log[0], ['write', MARK, '']);
  assert.equal(f.log.findIndex((e) => e[0] === 'run' && e[1].includes('attach')) > 0, true);
});

test('attach: a dead mark pid is left for the bridge to overwrite', () => {
  const f = fakeSys({ files: { ...PINNED, [MARK]: '4242\n' } });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.equal(f.log.some((e) => e[0] === 'write'), false);
});

test("attach: own systemd scope, bound to the service this node runs in (the herdr server's unit)", () => {
  const f = fakeSys({ files: { ...PINNED, [CGROUP]: IN_UNIT('herdr-second.service') } });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.deepEqual(runs(f.log), [
    ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit', 'herdr-buzz-w6J-p1-1700000000',
      '-p', 'BindsTo=herdr-second.service', '-p', 'After=herdr-second.service', '--', ...TAIL],
  ]);
});

test('attach: own systemd scope, unbound when the node runs outside a service', () => {
  for (const cgroup of [IN_UNIT('vte-spawn-1234.scope'), '0::/\n', null]) {
    const f = fakeSys({ files: { ...PINNED, [CGROUP]: cgroup } });
    if (cgroup === null) delete f.files[CGROUP];
    assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
    assert.deepEqual(runs(f.log), [['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit', 'herdr-buzz-w6J-p1-1700000000', '--', ...TAIL]], String(cgroup));
  }
});

test('attach: scope = false runs the bridge directly, no systemctl', () => {
  const f = fakeSys({ files: { ...PINNED } });
  assert.deepEqual(buzz.attach(ctx(f.sys, { settings: { bridge: '~/herdr-buzz/bin/bridge', scope: false } })), { state: 'attached' });
  assert.deepEqual(runs(f.log), [TAIL]);
});

test('attach: non-zero exit → failed with the status and first stderr line', () => {
  const f = fakeSys({ files: { ...PINNED }, attach: () => ({ status: 1, stdout: '', stderr: 'Failed to start transient scope unit\nmore\n' }) });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'failed', reason: 'bridge attach exited 1: Failed to start transient scope unit' });
  const quiet = fakeSys({ files: { ...PINNED }, attach: () => ({ status: null, stdout: '', stderr: '' }) });
  assert.deepEqual(buzz.attach(ctx(quiet.sys)), { state: 'failed', reason: 'bridge attach exited null' });
});

test('attach: exit 0 and a live mark pid still running the bridge script (before exec) → attached', () => {
  const f = fakeSys({ files: { ...PINNED }, attach: () => {
    f.files[MARK] = '6161\n';
    f.procs[6161] = `bash /tmp/t/bin/bridge attach ${PANE} `;
    return { status: 0, stdout: '', stderr: '' };
  } });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.equal(buzz.status(ctx(f.sys)), 'detached', 'status keeps the full ownership check');
});

test('attach: exit 0 but no mark, or a dead mark pid → failed', () => {
  const none = fakeSys({ files: { ...PINNED }, attach: () => ({ status: 0, stdout: 'attached\n', stderr: '' }) });
  assert.deepEqual(buzz.attach(ctx(none.sys)), { state: 'failed', reason: 'bridge did not start' });
  const dead = fakeSys({ files: { ...PINNED }, attach: () => { dead.files[MARK] = '6262\n'; return { status: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(buzz.attach(ctx(dead.sys)), { state: 'failed', reason: 'bridge did not start' });
});

test('detach: runs bridge detach on the recorded pane with the marks dir pinned; needs no agent or config', () => {
  const f = fakeSys();
  assert.equal(buzz.detach({ agent: null, instance: { pane_id: PANE }, herdrName: null, config: null, settings: { bridge: BRIDGE }, node: null, sys: f.sys }), undefined);
  assert.deepEqual(runs(f.log), [['env', `HERDR_PLUGIN_STATE_DIR=${MARKS}`, BRIDGE, 'detach', PANE]]);
});

test('observe: no bridge on the pane → nothing', () => {
  assert.equal(buzz.observe(ctx(fakeSys().sys, { config: null })), null);
});

test('observe: a bridge started by hand (herdr-buzz popup) yields the channel config rostr should keep', () => {
  // after exec the mark pid is buzz-acp; the pane is in --agent-args, the channel in --channels.
  // The public key becomes the npub (NIP-19 test vector); the private key is never read into the config.
  const acp = `/usr/bin/buzz-acp --agent-command python3 --agent-args=/x/tee.py,--channel,chan-9,--pane,${PANE} --channels chan-9 --subscribe all `;
  const f = fakeSys({
    files: {
      [MARK]: '777\n', ...PINNED,
      [`${HOME}/.config/buzz-acp/agents/social_media_manager.env`]:
        "BUZZ_PRIVATE_KEY='secret'\nBUZZ_PUBLIC_KEY='3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d'\nBUZZ_RELAY_URL='wss://relay'\nBUZZ_CHANNEL='chan-9'\n",
    },
    procs: { 777: acp },
  });
  assert.deepEqual(buzz.observe(ctx(f.sys, { config: null })), {
    config: { identity: 'social_media_manager', npub: 'npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6', relay: 'wss://relay', channel: 'chan-9' },
  });
  assert.deepEqual(runs(f.log), []); // observing never runs the bridge
});

test('observe: a bridge still in the herdr-buzz script (before exec) names its identity itself', () => {
  const f = fakeSys({ files: { [MARK]: '778\n' }, procs: { 778: bridgeCmd(PANE) } });
  assert.deepEqual(buzz.observe(ctx(f.sys, { config: null })).config, { identity: 'CTO', channel: 'chan-1' });
});

test('stoppedByHand: only `bridge detach` deletes the mark; a crashed bridge leaves it', () => {
  assert.equal(buzz.stoppedByHand(ctx(fakeSys().sys)), true);                                        // mark deleted
  assert.equal(buzz.stoppedByHand(ctx(fakeSys({ files: { [MARK]: '5151\n' } }).sys)), false);        // process died, mark left
});

test('no bridge in node.toml: attach fails with how to fix it and runs nothing; detach runs nothing', () => {
  const f = fakeSys({ files: { ...PINNED } });
  assert.deepEqual(buzz.attach(ctx(f.sys, { settings: {} })), { state: 'failed', reason: 'no bridge: set bridge in [channels.buzz] of node.toml' });
  buzz.detach(ctx(f.sys, { settings: {} }));
  assert.deepEqual(runs(f.log), []);
});
