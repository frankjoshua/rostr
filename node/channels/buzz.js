'use strict';
// Configured channel: attaches the agent's pane to Buzz by starting herdr-buzz's bridge on it.
// The identity's private key stays in <identities>/<identity>.env on this computer.
const IDENTITY_RE = /^[A-Za-z0-9._-]{1,64}$/;
// herdr-buzz's own locations; the bridge script has no default and comes from node.toml.
const DEFAULTS = {
  identities: '~/.config/buzz-acp/agents',
  marks: '~/.local/state/herdr/plugins/herdr-buzz',
  scope: true,
};

function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('buzz config must be an object');
  if (typeof config.identity !== 'string' || !IDENTITY_RE.test(config.identity)) {
    throw new Error('buzz config needs identity: 1-64 characters of A-Z a-z 0-9 . _ -');
  }
  for (const f of ['npub', 'relay', 'channel']) {
    if (config[f] != null && (typeof config[f] !== 'string' || config[f] === '')) throw new Error(`buzz ${f} must be a non-empty string when set`);
  }
}

function display({ identity, npub, relay }) {
  return { text: `Buzz #${identity}${npub ? ` (${npub})` : ''}${relay ? ` on ${relay}` : ''}` };
}

function setup({ settings, instance, sys }) {
  const home = sys.env.HOME;
  const s = { ...DEFAULTS, ...settings };
  const tilde = (p) => p?.replace(/^~(?=\/|$)/, home);
  const marks = tilde(s.marks);
  const pane = instance.pane_id;
  return { home, pane, bridge: tilde(s.bridge), identities: tilde(s.identities), marks, scope: s.scope !== false,
    mark: `${marks}/${pane.replace(/:/g, '_')}` };
}

// The mark holds the pid of the bridge `bridge attach` started. Only a positive integer counts:
// process.kill(0, 0) would probe our own process group and always succeed.
function markPid(sys, mark) {
  const text = (sys.readFile(mark) ?? '').trim();
  return /^[1-9][0-9]*$/.test(text) ? Number(text) : null;
}

// Every cmdline word ends in a space, so `w6J:p1 ` never matches `w6J:p12`.
function bridgeOwns(sys, pid, pane) {
  if (pid === null || !sys.pidAlive(pid)) return false;
  const cmd = sys.cmdline(pid) ?? '';
  return (cmd.includes(` ${pane} `) || cmd.includes(`,${pane} `)) && (cmd.includes('herdr-buzz') || cmd.includes('buzz-acp'));
}

// The systemd service this node runs in. The startup hook starts the loop from the herdr server, so that
// is the server's own unit (herdr.service, or another session's); a loop started outside a service binds
// nothing. Never a fixed name: a test or second session would bind its bridges to the wrong herdr.
function serviceUnit(sys) {
  const line = (sys.readFile('/proc/self/cgroup') ?? '').split('\n').find((l) => l.startsWith('0::'));
  const unit = line?.slice(3).split('/').pop();
  return unit?.endsWith('.service') ? unit : null;
}

function status(ctx) {
  const { pane, mark } = setup(ctx);
  return bridgeOwns(ctx.sys, markPid(ctx.sys, mark), pane) ? 'attached' : 'detached';
}

function attach(ctx) {
  const { sys, config: { identity } } = ctx;
  const p = setup(ctx);
  if (status(ctx) === 'attached') return { state: 'attached' };
  if (!p.bridge) return { state: 'failed', reason: 'no bridge: set bridge in [channels.buzz] of node.toml' };
  const idFile = `${p.identities}/${identity}.env`;
  // Without a pinned BUZZ_CHANNEL, `bridge attach` would mint a new identity and channel.
  if (!/^BUZZ_CHANNEL=/m.test(sys.readFile(idFile) ?? '')) return { state: 'failed', reason: `no pinned Buzz identity ${idFile}` };
  // A live pid that is not this pane's bridge makes `bridge attach` answer "already attached".
  const pid = markPid(sys, p.mark);
  if (pid !== null && sys.pidAlive(pid)) sys.writeFile(p.mark, '');
  // HERDR_PLUGIN_STATE_DIR pins the bridge's mark dir to `marks`: rostr-node's own environment points it elsewhere.
  const tail = ['env', `HERDR_PLUGIN_STATE_DIR=${p.marks}`, `BUZZ_AGENT_NAME=${identity}`, `PATH=${p.home}/.local/bin:${sys.env.PATH}`, p.bridge, 'attach', p.pane];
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
  // `bridge attach` writes the pid of `setsid bash -c "exec herdr-buzz …" &` and returns before the exec, so the
  // pid's cmdline may not show herdr-buzz yet: a live pid is enough here, status() checks ownership on later passes.
  const started = markPid(sys, p.mark);
  return started !== null && sys.pidAlive(started) ? { state: 'attached' } : { state: 'failed', reason: 'bridge did not start' };
}

function detach(ctx) {
  const { bridge, marks, pane } = setup(ctx);
  if (bridge) ctx.sys.run(['env', `HERDR_PLUGIN_STATE_DIR=${marks}`, bridge, 'detach', pane]);
}

// A bridge on the agent's pane that rostr did not start (herdr-buzz's prefix+y popup), looked at only when the
// agent has no configured buzz channel: the config rostr should keep for it (spec §6.3, §7), or null. Reads
// the identity's public values only; the private key stays in the file.
function observe(ctx) {
  const { sys } = ctx;
  const p = setup(ctx);
  const pid = markPid(sys, p.mark);
  if (!bridgeOwns(sys, pid, p.pane)) return null;
  const cmd = sys.cmdline(pid) ?? '';
  // before exec: `herdr-buzz <identity> <pane> <channel>`; after: `buzz-acp … --channels <channel>`
  const script = new RegExp(`herdr-buzz (\\S+) ${p.pane.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (\\S+) `).exec(cmd);
  const channel = script?.[2] ?? /--channels[ =](\S+)/.exec(cmd)?.[1] ?? null;
  const envOf = (name) => sys.readFile(`${p.identities}/${name}.env`) ?? '';
  const identity = script?.[1]
    ?? (channel && sys.listDir(p.identities).map((f) => f.replace(/\.env$/, '')).find((n) => envValue(envOf(n), 'BUZZ_CHANNEL') === channel))
    ?? null;
  if (!identity) return null; // a buzz channel names its identity; without one there is nothing to keep
  const env = envOf(identity);
  const pub = envValue(env, 'BUZZ_PUBLIC_KEY');
  const relay = envValue(env, 'BUZZ_RELAY_URL');
  return { config: { identity, ...(/^[0-9a-f]{64}$/.test(pub ?? '') && { npub: npub(pub) }), ...(relay && { relay }), ...(channel && { channel }) } };
}

// A bridge stopped on purpose: only `bridge detach` (the popup's detach, rostr's own) deletes the mark; a
// bridge that crashed or died with herdr leaves it behind.
const stoppedByHand = (ctx) => !ctx.sys.exists(setup(ctx).mark);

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

module.exports = { id: 'buzz', version: 1, source: 'configured', validate, display, status, attach, detach, observe, stoppedByHand };
