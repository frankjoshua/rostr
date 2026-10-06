'use strict';
const { spawnSync } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// herdr's rule (src/session.rs): $XDG_CONFIG_HOME/herdr/herdr.sock, or …/sessions/<name>/herdr.sock.
function socketPathFor(session) {
  const base = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'herdr');
  return !session || session === 'default' ? path.join(base, 'herdr.sock') : path.join(base, 'sessions', session, 'herdr.sock');
}

class HerdrError extends Error {
  constructor(message, code) { super(message); this.name = 'HerdrError'; this.code = code; }
}

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

// Every CLI call goes to one herdr server: HERDR_SOCKET_PATH beats HERDR_SESSION in herdr's precedence,
// and we never pass --session (which would beat both).
function makeHerdr({ socketPath, bin = process.env.HERDR_BIN_PATH || 'herdr', spawn = spawnSync }) {
  const env = { ...process.env, HERDR_SOCKET_PATH: socketPath };

  // Success: `{"id":…,"result":{…}}` on stdout → result. `pane run` prints nothing → {}. `--version` prints text.
  // Failure: exit 1 with `{"id":…,"error":{code,message}}` on stderr → HerdrError with that code.
  // Messages name only the subcommand: `pane run` arguments carry profile env, which never leaves the computer.
  function cli(args, { timeout = 30_000 } = {}) {
    const what = `herdr ${args.slice(0, 2).join(' ')}`;
    const r = spawn(bin, args, { encoding: 'utf8', timeout, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error) throw new HerdrError(`${what}: ${r.error.message}`, r.error.code || 'spawn_failed');
    if (r.status !== 0) {
      const err = parse(r.stderr)?.error;
      if (err) throw new HerdrError(`${what}: ${err.code} ${err.message}`, err.code);
      throw new HerdrError(`${what} exited ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`, `exit_${r.status}`);
    }
    const out = (r.stdout || '').trim();
    if (!out) return {};
    const json = parse(out);
    return json ? (json.result ?? json) : out;
  }

  const version = () => { try { return String(cli(['--version'])).replace(/^herdr\s+/, ''); } catch { return null; } };

  // Long-lived events.subscribe on the raw socket. The first line is the ack
  // ({"result":{"type":"subscription_started"}}); later lines are {"event":"pane_exited","data":{…}}.
  // onClose(err|null) on EOF (herdr stopped or handed off), socket error, or a rejected subscribe.
  function subscribe(types, onEvent, onClose) {
    const sock = net.createConnection(socketPath);
    let buf = '', acked = false, err = null;
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(`${JSON.stringify({ id: 'rostr-sub', method: 'events.subscribe', params: { subscriptions: types.map((type) => ({ type })) } })}\n`));
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const obj = parse(line);
        if (!obj) continue;
        if (!acked) {
          acked = true;
          if (obj.error) { err = new HerdrError(`events.subscribe rejected: ${obj.error.code} ${obj.error.message}`, obj.error.code); sock.destroy(); }
          continue;
        }
        if (obj.event) onEvent(obj);
      }
    });
    sock.on('error', (e) => { err = err || e; });
    sock.on('close', () => onClose(err));
    return sock;
  }

  return { cli, version, subscribe, socketPath };
}

module.exports = { makeHerdr, socketPathFor, HerdrError };
