'use strict';
// Configured channel: attaches the agent's pane to Buzz by starting herdr-buzz's bridge on it, and reads the
// bridge's state only through `bridge status <pane>`, herdr-buzz's interface (its state files are its own).
// The identity's private key stays in <identities>/<identity>.env on this computer.
const IDENTITY_RE = /^[A-Za-z0-9._-]{1,64}$/;
// herdr-buzz's identity files; the bridge script has no default and comes from node.toml.
const DEFAULTS = {
  identities: '~/.config/buzz-acp/agents',
  scope: true,
};
const SETTINGS = ['bridge', ...Object.keys(DEFAULTS)];
// After `bridge attach` returns: look up to 10 more times, 300 ms apart (3 s), for the bridge to be up.
const STATUS_STEP_MS = 300, STATUS_STEPS = 10;

function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('buzz config must be an object');
  if (typeof config.identity !== 'string' || !IDENTITY_RE.test(config.identity)) {
    throw new Error('buzz config needs identity: 1-64 characters of A-Z a-z 0-9 . _ -');
  }
  for (const f of ['npub', 'relay', 'channel']) {
    if (config[f] != null && (typeof config[f] !== 'string' || config[f] === '')) throw new Error(`buzz ${f} must be a non-empty string when set`);
  }
}

// node.toml [channels.buzz]
function validateSettings(settings) {
  const unknown = Object.keys(settings).find((k) => !SETTINGS.includes(k));
  if (unknown) throw new Error(`unknown key "${unknown}" (known: ${SETTINGS.join(', ')})`);
}

function display({ identity, npub, relay }) {
  return { text: `Buzz #${identity}${npub ? ` (${npub})` : ''}${relay ? ` on ${relay}` : ''}` };
}
// For anyone who sees the agent: that it is on Buzz and under which identity, never the key or the relay.
const label = ({ identity }) => `Buzz #${identity}`;

function setup({ settings, instance, sys }) {
  const home = sys.env.HOME;
  const s = { ...DEFAULTS, ...settings };
  const tilde = (p) => p?.replace(/^~(?=\/|$)/, home);
  // herdr's state dir for the herdr-buzz plugin, by herdr's rule: what its popup's bridge gets, and herdr-buzz's own
  // default without XDG_STATE_HOME. Always passed: rostr-node's HERDR_PLUGIN_STATE_DIR is rostr's.
  const state = `${sys.env.XDG_STATE_HOME || `${home}/.local/state`}/herdr/plugins/herdr-buzz`;
  return { home, pane: instance.id, bridge: tilde(s.bridge), identities: tilde(s.identities), state, scope: s.scope !== false };
}

// What `bridge attach` and `bridge status` run with: the identity pinned when rostr knows it, ~/.local/bin for buzz.
const bridgeEnv = (p, sys, identity) => ['env', `HERDR_PLUGIN_STATE_DIR=${p.state}`,
  ...(identity ? [`BUZZ_AGENT_NAME=${identity}`] : []), `PATH=${p.home}/.local/bin:${sys.env.PATH}`];

// `bridge status <pane>`: line 1 attached | died (record left, process gone: never a decision) | detached (never
// attached, or `bridge detach`), then `agent: `, `channel: `, `log: ` lines. Stdout only: stderr may carry noise. A
// failed command or another first line is no answer (null).
function parseStatus(r) {
  if (r.status !== 0) return null;
  const [first, ...rest] = String(r.stdout ?? '').split('\n').map((l) => l.trim());
  if (!['attached', 'died', 'detached'].includes(first)) return null;
  const field = (key) => rest.find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1).trim() ?? '';
  return { state: first, agent: field('agent'), channel: field('channel'), log: field('log') };
}

function bridgeStatus(ctx, p = setup(ctx)) {
  if (!p.bridge) return null;
  return parseStatus(ctx.sys.run([...bridgeEnv(p, ctx.sys, ctx.config?.identity), p.bridge, 'status', p.pane]));
}

// The systemd service this node runs in. The startup hook starts the loop from the herdr server, so that
// is the server's own unit (herdr.service, or another session's); a loop started outside a service binds
// nothing. Never a fixed name: a test or second session would bind its bridges to the wrong herdr.
function serviceUnit(sys) {
  const line = (sys.readFile('/proc/self/cgroup') ?? '').split('\n').find((l) => l.startsWith('0::'));
  const unit = line?.slice(3).split('/').pop();
  return unit?.endsWith('.service') ? unit : null;
}

const status = (ctx) => (bridgeStatus(ctx)?.state === 'attached' ? 'attached' : 'detached');

// A hand-attached bridge can exist before rostr knows its configuration. Do not expose a shell to it.
function blocksSleep(ctx) {
  const p = setup({ ...ctx, settings: ctx.settings || {} });
  return !!p.bridge && !['died', 'detached'].includes(bridgeStatus(ctx, p)?.state);
}

// Called after status() said not attached (node/attach.js).
function attach(ctx) {
  const { sys, config: { identity } } = ctx;
  const p = setup(ctx);
  if (!p.bridge) return { state: 'failed', reason: 'no bridge: set bridge in [channels.buzz] of node.toml' };
  const idFile = `${p.identities}/${identity}.env`;
  // Without a pinned BUZZ_CHANNEL, `bridge attach` would mint a new identity and channel.
  if (!/^BUZZ_CHANNEL=/m.test(sys.readFile(idFile) ?? '')) return { state: 'failed', reason: `no pinned Buzz identity ${idFile}` };
  const tail = [...bridgeEnv(p, sys, identity), p.bridge, 'attach', p.pane];
  // `bridge attach` backgrounds the long-lived herdr-buzz and exits. Its own scope keeps that child out of
  // the herdr server's cgroup, and BindsTo stops it with herdr (the next pass re-attaches after a restart).
  let argv = tail;
  if (p.scope) {
    const unit = serviceUnit(sys);
    const bind = unit ? ['-p', `BindsTo=${unit}`, '-p', `After=${unit}`] : [];
    argv = ['systemd-run', '--user', '--scope', '--quiet', '--collect',
      '--unit', `herdr-buzz-${p.pane.replace(/:/g, '-')}-${Math.floor(sys.now() / 1000)}`, ...bind, '--', ...tail];
  }
  const r = sys.run(argv);
  if (r.status !== 0) {
    const line = String(r.stderr ?? '').split('\n')[0].trim();
    return { state: 'failed', reason: `bridge attach exited ${r.status}${line ? `: ${line}` : ''}` };
  }
  for (let step = 0; ; step++) {
    const s = bridgeStatus(ctx, p);
    if (s?.state === 'attached') return { state: 'attached' };
    if (s?.state === 'died') return { state: 'failed', reason: `bridge died on start${s.log ? ` (log: ${s.log})` : ''}` };
    if (step === STATUS_STEPS) return { state: 'pending', reason: 'bridge not attached yet' };
    sys.sleep(STATUS_STEP_MS);
  }
}

// Throws when `bridge detach` fails: the bridge is still on the pane (node/attach.js keeps its record).
function detach(ctx) {
  const { bridge, state, pane } = setup(ctx);
  if (!bridge) return;
  const r = ctx.sys.run(['env', `HERDR_PLUGIN_STATE_DIR=${state}`, bridge, 'detach', pane]);
  if (r.status !== 0) {
    const line = String(r.stderr ?? '').split('\n')[0].trim();
    throw new Error(`bridge detach exited ${r.status}${line ? `: ${line}` : ''}`);
  }
}

// A bridge on the agent's pane that rostr did not start (herdr-buzz's prefix+y popup), looked at only when the
// agent has no configured buzz channel: the config rostr should keep for it (spec §6.3, §7), or null. Identity and
// channel are what the bridge runs as; an identity this computer has no file for could not be restored. Reads
// the identity's public values only; the private key stays in the file.
function observe(ctx) {
  const p = setup(ctx);
  const s = bridgeStatus(ctx, p);
  if (s?.state !== 'attached' || !s.channel || !IDENTITY_RE.test(s.agent)) return null;
  const env = ctx.sys.readFile(`${p.identities}/${s.agent}.env`);
  if (env === null) return null;
  const pub = envValue(env, 'BUZZ_PUBLIC_KEY');
  const relay = envValue(env, 'BUZZ_RELAY_URL');
  return { config: { identity: s.agent, ...(/^[0-9a-f]{64}$/.test(pub ?? '') && { npub: npub(pub) }), ...(relay && { relay }), channel: s.channel } };
}

// A bridge stopped on purpose: `detached` comes only from `bridge detach` (the popup's detach, rostr's own); a bridge
// that crashed or died with herdr or the computer is `died`. No answer is no decision.
const stoppedByHand = (ctx) => bridgeStatus(ctx)?.state === 'detached';

const envValue = (text, key) => text.split('\n').map((l) => l.trim()).find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1).replace(/^['"]|['"]$/g, '') || null;

// hex public key → npub (NIP-19 bech32)
function npub(hex) {
  const C = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const polymod = (v) => v.reduce((c, x) => { const b = c >> 25; c = ((c & 0x1ffffff) << 5) ^ x; G.forEach((g, i) => { if ((b >> i) & 1) c ^= g; }); return c; }, 1);
  const words = []; let acc = 0, bits = 0;
  for (const byte of Buffer.from(hex, 'hex')) { acc = (acc << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31); } }
  if (bits) words.push((acc << (5 - bits)) & 31);
  const hrp = [...'npub'].map((c) => c.charCodeAt(0));
  const pm = polymod([...hrp.map((c) => c >> 5), 0, ...hrp.map((c) => c & 31), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const sum = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return `npub1${[...words, ...sum].map((w) => C[w]).join('')}`;
}

module.exports = { id: 'buzz', version: 1, source: 'configured', hosts: ['herdr'], validate, validateSettings, display, label, status, attach, detach, observe, stoppedByHand, blocksSleep };
