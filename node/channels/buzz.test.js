const test = require('node:test');
const assert = require('node:assert/strict');
const buzz = require('./buzz');

const HOME = '/home/u';
const PANE = 'w6J:p1';
const STATE = `${HOME}/.local/state/herdr/plugins/herdr-buzz`;
const BRIDGE = `${HOME}/herdr-buzz/bin/bridge`;
const ID_FILE = `${HOME}/.config/buzz-acp/agents/CTO.env`;
const NPUB = 'npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6'; // the NIP-19 example key
const ENV = (identity = 'CTO', state = STATE) => ['env', `HERDR_PLUGIN_STATE_DIR=${state}`, ...(identity ? [`BUZZ_AGENT_NAME=${identity}`] : []), `PATH=${HOME}/.local/bin:/usr/bin`];
const TAIL = [...ENV(), BRIDGE, 'attach', PANE];
const STATUS = [...ENV(), BRIDGE, 'status', PANE];

// `bridge status <pane>` answers as herdr-buzz's does: line 1 the state, then agent, channel and log.
const ran = (stdout, o = {}) => ({ status: 0, stdout, stderr: '', ...o });
const said = (state, agent = 'CTO', channel = 'chan-1') => ran(`${state}\nagent: ${agent}\nchannel: ${channel}\nlog: ${STATE}/w6J_p1.log\n`);

// Fake sys: every run and sleep is logged in order. The bridge on the pane starts in `bridge` (detached);
// `bridge attach` attaches it unless `attach` says otherwise; `status` (a list, the last answer repeats)
// overrides what `bridge status` answers. The node runs in herdr.service's cgroup (the startup hook starts it
// from the herdr server).
const CGROUP = '/proc/self/cgroup';
const IN_UNIT = (unit) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`;
function fakeSys({ files: given = {}, bridge = 'detached', status = null, attach = null, detach = null, env = {} } = {}) {
  const files = { [CGROUP]: IN_UNIT('herdr.service'), ...given };
  const log = [];
  const sys = {
    env: { HOME, PATH: '/usr/bin', ...env },
    now: () => 1_700_000_000_999,
    readFile: (p) => { log.push(['read', p]); return p in files ? files[p] : null; },
    sleep: (ms) => log.push(['sleep', ms]),
    run: (argv) => {
      log.push(['run', argv]);
      const cmd = argv.at(-2);
      if (cmd === 'attach') {
        if (attach) return attach();
        bridge = 'attached';
      }
      if (cmd === 'status') return status ? (status.length > 1 ? status.shift() : status[0]) : said(bridge);
      if (cmd === 'detach') {
        if (detach) return detach();
        bridge = 'detached';
      }
      return ran('');
    },
  };
  return { sys, log, files };
}
const ctx = (sys, o = {}) => ({
  agent: { id: 'id-cto' }, instance: { id: PANE, workspace_id: 'w6J', name: 'cto' },
  config: { identity: 'CTO' }, settings: { bridge: '~/herdr-buzz/bin/bridge' }, node: { name: 'workstation', ssh_target: null }, sys, ...o,
});
const runs = (log) => log.filter((e) => e[0] === 'run').map((e) => e[1]);
const sleeps = (log) => log.filter((e) => e[0] === 'sleep').map((e) => e[1]);
const PINNED = { [ID_FILE]: 'BUZZ_PUBLIC_KEY=abc\nBUZZ_CHANNEL=chan-1\n' };

test('buzz is a configured channel type with status, attach, detach, observe and stoppedByHand', () => {
  assert.equal(buzz.id, 'buzz');
  assert.equal(buzz.version, 1);
  assert.equal(buzz.source, 'configured');
  for (const f of ['validateSettings', 'status', 'attach', 'detach', 'observe', 'stoppedByHand']) assert.equal(typeof buzz[f], 'function');
});

test('sleep refuses a live hand-attached bridge or unverified bridge state', () => {
  for (const [bridge, blocked] of [['detached', false], ['died', false], ['attached', true]]) {
    assert.equal(buzz.blocksSleep(ctx(fakeSys({ bridge }).sys, { config: null })), blocked);
  }
  assert.equal(buzz.blocksSleep(ctx(fakeSys({ status: [ran('error', { status: 1 })] }).sys)), true);
  assert.equal(buzz.blocksSleep(ctx(fakeSys().sys, { settings: undefined })), false);
});

test('validateSettings: bridge, identities and scope; any other key (the old marks) is named', () => {
  assert.doesNotThrow(() => buzz.validateSettings({}));
  assert.doesNotThrow(() => buzz.validateSettings({ bridge: '~/b', identities: '~/ids', scope: false }));
  assert.throws(() => buzz.validateSettings({ bridge: '~/b', marks: '~/.local/state/herdr/plugins/herdr-buzz' }),
    { message: 'unknown key "marks" (known: bridge, identities, scope)' });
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

test('label: on Buzz, under which identity; never the key or the relay', () => {
  assert.equal(buzz.label({ identity: 'CTO', npub: NPUB, relay: 'wss://buzz.example', channel: 'chan-1' }), 'Buzz #CTO');
});

test('display: #identity, plus (npub) and on relay when set', () => {
  assert.deepEqual(buzz.display({ identity: 'CTO' }, {}), { text: 'Buzz #CTO' });
  assert.deepEqual(buzz.display({ identity: 'CTO', npub: NPUB }, {}), { text: `Buzz #CTO (${NPUB})` });
  assert.deepEqual(buzz.display({ identity: 'CTO', relay: 'wss://buzz.example' }, {}), { text: 'Buzz #CTO on wss://buzz.example' });
  assert.deepEqual(buzz.display({ identity: 'CTO', npub: NPUB, relay: 'wss://buzz.example', channel: 'chan-1' }, {}),
    { text: `Buzz #CTO (${NPUB}) on wss://buzz.example` });
});

test('status: runs `bridge status <pane>` with the state dir and identity pinned; attached iff line 1 says so', () => {
  const f = fakeSys({ bridge: 'attached' });
  assert.equal(buzz.status(ctx(f.sys)), 'attached');
  assert.deepEqual(runs(f.log), [STATUS]);
  for (const state of ['died', 'detached']) assert.equal(buzz.status(ctx(fakeSys({ bridge: state }).sys)), 'detached', state);
});

test('status: extra lines, surrounding blanks and stderr noise are ignored; stdout line 1 decides', () => {
  const noisy = ran(`attached  \nagent: CTO\nchannel: chan-1\nlog: /l\nsomething new: x\n`, { stderr: 'detached\nwarning: x\n' });
  assert.equal(buzz.status(ctx(fakeSys({ status: [noisy] }).sys)), 'attached');
  assert.equal(buzz.status(ctx(fakeSys({ status: [ran('attached')] }).sys)), 'attached'); // no other lines
  assert.equal(buzz.status(ctx(fakeSys({ status: [ran('detached\n', { stderr: 'attached\n' })] }).sys)), 'detached');
});

test('status: a failed command or an unreadable answer is not attached', () => {
  for (const r of [ran('attached\n', { status: 1 }), ran('', { status: null, stderr: 'bridge: ENOENT' }), ran(''), ran('Attached\n'),
    ran('running\n'), ran('\nattached\n'), ran('agent: CTO\n')]) {
    assert.equal(buzz.status(ctx(fakeSys({ status: [r] }).sys)), 'detached', JSON.stringify(r));
  }
});

test('stoppedByHand: only `detached` (never attached, or `bridge detach`); died, failures and noise are not', () => {
  const by = (o) => buzz.stoppedByHand(ctx(fakeSys(o).sys));
  assert.equal(by({ bridge: 'detached' }), true);
  assert.equal(by({ status: [ran('detached', { stderr: 'noise' })] }), true);
  assert.equal(by({ bridge: 'died' }), false);      // crash, kill, herdr restart, reboot: the record stays
  assert.equal(by({ bridge: 'attached' }), false);
  for (const r of [ran('detached\n', { status: 2 }), ran('', { status: null }), ran('stopped\n'), ran('')]) {
    assert.equal(by({ status: [r] }), false, JSON.stringify(r));
  }
  const f = fakeSys();
  buzz.stoppedByHand(ctx(f.sys));
  assert.deepEqual(runs(f.log), [STATUS]);
});

test("settings: bridge and identities from node.toml, ~ expands to HOME; herdr's state dir for herdr-buzz follows XDG_STATE_HOME", () => {
  const f = fakeSys({ files: { [`${HOME}/ids/CTO.env`]: 'BUZZ_CHANNEL=c\n' }, env: { XDG_STATE_HOME: '/x' } });
  assert.deepEqual(buzz.attach(ctx(f.sys, { settings: { bridge: '~/bb/bridge', identities: '~/ids', scope: false } })), { state: 'attached' });
  const env = ENV('CTO', '/x/herdr/plugins/herdr-buzz');
  assert.deepEqual(runs(f.log), [[...env, `${HOME}/bb/bridge`, 'attach', PANE], [...env, `${HOME}/bb/bridge`, 'status', PANE]]);
});

test('attach: identity file missing or not pinned to a channel → failed, nothing run', () => {
  const missing = fakeSys();
  assert.deepEqual(buzz.attach(ctx(missing.sys)), { state: 'failed', reason: `no pinned Buzz identity ${ID_FILE}` });
  const unpinned = fakeSys({ files: { [ID_FILE]: 'BUZZ_PUBLIC_KEY=abc\n# BUZZ_CHANNEL=x\n' } });
  assert.deepEqual(buzz.attach(ctx(unpinned.sys)), { state: 'failed', reason: `no pinned Buzz identity ${ID_FILE}` });
  assert.deepEqual([...runs(missing.log), ...runs(unpinned.log)], []);
});

test("attach: own systemd scope, bound to the service this node runs in (the herdr server's unit); then bridge status", () => {
  const f = fakeSys({ files: { ...PINNED, [CGROUP]: IN_UNIT('herdr-second.service') } });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.deepEqual(runs(f.log), [
    ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit', 'herdr-buzz-w6J-p1-1700000000',
      '-p', 'BindsTo=herdr-second.service', '-p', 'After=herdr-second.service', '--', ...TAIL],
    STATUS,
  ]);
  assert.deepEqual(sleeps(f.log), []);
});

test('attach: own systemd scope, unbound when the node runs outside a service', () => {
  for (const cgroup of [IN_UNIT('vte-spawn-1234.scope'), '0::/\n', null]) {
    const f = fakeSys({ files: { ...PINNED, [CGROUP]: cgroup } });
    if (cgroup === null) delete f.files[CGROUP];
    assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
    assert.deepEqual(runs(f.log)[0], ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit', 'herdr-buzz-w6J-p1-1700000000', '--', ...TAIL], String(cgroup));
  }
});

test('attach: scope = false runs the bridge directly, no systemctl', () => {
  const f = fakeSys({ files: { ...PINNED } });
  assert.deepEqual(buzz.attach(ctx(f.sys, { settings: { bridge: '~/herdr-buzz/bin/bridge', scope: false } })), { state: 'attached' });
  assert.deepEqual(runs(f.log), [TAIL, STATUS]);
});

test('attach: non-zero exit → failed with the status and first stderr line, no status asked', () => {
  const f = fakeSys({ files: { ...PINNED }, attach: () => ({ status: 1, stdout: '', stderr: 'Failed to start transient scope unit\nmore\n' }) });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'failed', reason: 'bridge attach exited 1: Failed to start transient scope unit' });
  assert.equal(runs(f.log).length, 1);
  const quiet = fakeSys({ files: { ...PINNED }, attach: () => ({ status: null, stdout: '', stderr: '' }) });
  assert.deepEqual(buzz.attach(ctx(quiet.sys)), { state: 'failed', reason: 'bridge attach exited null' });
});

test('attach: exit 0, then bridge status until it says attached, in short steps', () => {
  const f = fakeSys({ files: { ...PINNED }, attach: () => ran('attached to #CTO\n'), status: [said('detached'), ran('', { status: 1 }), said('attached')] });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'attached' });
  assert.deepEqual(runs(f.log).slice(1), [STATUS, STATUS, STATUS]);
  assert.deepEqual(sleeps(f.log), [300, 300]);
});

test('attach: not attached within about 3 s → pending, the next pass looks again', () => {
  const f = fakeSys({ files: { ...PINNED }, attach: () => ran('attached to #CTO\n'), status: [said('detached')] });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'pending', reason: 'bridge not attached yet' });
  const waited = sleeps(f.log).reduce((a, b) => a + b, 0);
  assert.ok(waited > 0 && waited <= 3000, `waited ${waited} ms`);
  assert.equal(runs(f.log).length, 1 + sleeps(f.log).length + 1);
});

test('attach: the bridge died right after starting → failed with its log, no more waiting', () => {
  const f = fakeSys({ files: { ...PINNED }, attach: () => ran('attached to #CTO\n'), status: [said('died')] });
  assert.deepEqual(buzz.attach(ctx(f.sys)), { state: 'failed', reason: `bridge died on start (log: ${STATE}/w6J_p1.log)` });
  assert.deepEqual(sleeps(f.log), []);
});

test('detach: runs bridge detach on the recorded pane with the state dir pinned; needs no agent or config', () => {
  const f = fakeSys();
  assert.equal(buzz.detach({ agent: null, instance: { id: PANE }, config: null, settings: { bridge: BRIDGE }, node: null, sys: f.sys }), undefined);
  assert.deepEqual(runs(f.log), [['env', `HERDR_PLUGIN_STATE_DIR=${STATE}`, BRIDGE, 'detach', PANE]]);
});

test('detach: a bridge detach that fails throws with its status and first stderr line, so it is not taken as detached', () => {
  const failing = (r) => buzz.detach({ agent: null, instance: { id: PANE }, config: null, settings: { bridge: BRIDGE }, node: null, sys: fakeSys({ detach: () => r }).sys });
  assert.throws(() => failing({ status: 1, stdout: '', stderr: 'herdr: no such pane\nmore\n' }), { message: 'bridge detach exited 1: herdr: no such pane' });
  assert.throws(() => failing({ status: null, stdout: '', stderr: `${BRIDGE}: ENOENT` }), { message: `bridge detach exited null: ${BRIDGE}: ENOENT` });
});

const SMM = `${HOME}/.config/buzz-acp/agents/social_media_manager.env`;
const SMM_ENV = "BUZZ_PRIVATE_KEY='secret'\nBUZZ_PUBLIC_KEY='3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d'\nBUZZ_RELAY_URL='wss://relay'\nBUZZ_CHANNEL='chan-9'\n";

test('observe: a bridge attached by hand (herdr-buzz popup) yields the channel config rostr should keep', () => {
  // identity and channel are what `bridge status` says attach started; the public key becomes the npub
  // (NIP-19 test vector) and the private key is never read into the config.
  const f = fakeSys({ files: { [SMM]: SMM_ENV }, status: [said('attached', 'social_media_manager', 'chan-9')] });
  assert.deepEqual(buzz.observe(ctx(f.sys, { config: null })), {
    config: { identity: 'social_media_manager', npub: NPUB, relay: 'wss://relay', channel: 'chan-9' },
  });
  assert.deepEqual(runs(f.log), [[...ENV(null), BRIDGE, 'status', PANE]]); // no identity pinned: the bridge names it
});

test('observe: an identity file without public key or relay gives identity and channel only', () => {
  const f = fakeSys({ files: { ...PINNED }, status: [said('attached', 'CTO', 'chan-7')] });
  assert.deepEqual(buzz.observe(ctx(f.sys, { config: null })), { config: { identity: 'CTO', channel: 'chan-7' } });
});

test('observe: nothing unless attached with a channel and an identity this computer has', () => {
  const none = (status, files = { [SMM]: SMM_ENV }) => {
    const f = fakeSys({ files, status: [status] });
    assert.equal(buzz.observe(ctx(f.sys, { config: null })), null, JSON.stringify(status));
    return f;
  };
  none(said('detached', 'social_media_manager', 'chan-9'));
  none(said('died', 'social_media_manager', 'chan-9'));
  none(said('attached', 'social_media_manager', ''));            // empty channel
  none(ran('attached\nagent: social_media_manager\nlog: /l\n')); // no channel line
  none(said('attached', '', 'chan-9'));                          // no identity
  none(said('attached', 'stranger', 'chan-9'));                  // no identity file here
  none(ran(said('attached', 'social_media_manager', 'chan-9').stdout, { status: 1 }));
  const odd = none(said('attached', '../../etc/passwd', 'chan-9'));
  assert.equal(odd.log.some((e) => e[0] === 'read' && e[1].includes('..')), false, 'an odd identity is never a path');
});

test('no bridge in node.toml: attach fails with how to fix it; nothing is run', () => {
  const f = fakeSys({ files: { ...PINNED } });
  const c = ctx(f.sys, { settings: {} });
  assert.deepEqual(buzz.attach(c), { state: 'failed', reason: 'no bridge: set bridge in [channels.buzz] of node.toml' });
  buzz.detach(c);
  assert.equal(buzz.status(c), 'detached');
  assert.equal(buzz.stoppedByHand(c), false);
  assert.equal(buzz.observe({ ...c, config: null }), null);
  assert.deepEqual(runs(f.log), []);
});
