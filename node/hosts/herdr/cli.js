'use strict';
const { execFile, spawnSync } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const herdrConfigDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'herdr');

// herdr's rule (src/session.rs): $XDG_CONFIG_HOME/herdr/herdr.sock, or …/sessions/<name>/herdr.sock.
function socketPathFor(session) {
  const base = herdrConfigDir();
  return !session || session === 'default' ? path.join(base, 'herdr.sock') : path.join(base, 'sessions', session, 'herdr.sock');
}

// herdr's session names (src/session.rs validate_name): ASCII letters, digits, '.', '_', '-'; not . or ..
const isSessionName = (name) => typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..';
function checkSession(name) {
  if (!isSessionName(name)) throw new Error(`"${name}" is not a herdr session name (ASCII letters, digits, ".", "_", "-")`);
  return name;
}

// The inverse of socketPathFor: which session a herdr socket belongs to.
function sessionOfSocket(socketPath) {
  const base = herdrConfigDir();
  const p = path.resolve(socketPath);
  if (p === path.join(base, 'herdr.sock')) return 'default';
  const rel = path.relative(path.join(base, 'sessions'), p).split(path.sep);
  if (rel.length === 2 && rel[1] === 'herdr.sock' && isSessionName(rel[0])) return rel[0];
  throw new Error(`HERDR_SOCKET_PATH ${socketPath} is not a herdr session socket (${path.join(base, 'herdr.sock')} or ${path.join(base, 'sessions/<name>/herdr.sock')}); set ROSTR_NODE_SESSION`);
}

// The herdr session a plugin hook or action runs in: ROSTR_NODE_SESSION, else the session of HERDR_SOCKET_PATH
// (herdr sets it for plugin hooks, actions and panes), else default. One node per session.
function nodeSession(env = process.env) {
  if (env.ROSTR_NODE_SESSION) return checkSession(env.ROSTR_NODE_SESSION);
  return env.HERDR_SOCKET_PATH ? sessionOfSocket(env.HERDR_SOCKET_PATH) : 'default';
}

// Where the node of a herdr session keeps its config: node.toml for the default session, node.<session>.toml for
// any other. ROSTR_NODE_CONFIG names the file outright.
const configFor = (session) => process.env.ROSTR_NODE_CONFIG
  || path.join(os.homedir(), '.config/rostr', session === 'default' ? 'node.toml' : `node.${session}.toml`);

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
  function answer(args, r) {
    const what = `herdr ${args.slice(0, 2).join(' ')}`;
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

  const cli = (args, { timeout = 30_000 } = {}) => answer(args, spawn(bin, args, { encoding: 'utf8', timeout, env, stdio: ['ignore', 'pipe', 'pipe'] }));

  // cli() without blocking: a pass asks herdr about every pane, and on a busy computer those answers together take
  // longer than the server waits for a ping.
  const read = (args, { timeout = 30_000 } = {}) => new Promise((resolve, reject) => {
    const child = execFile(bin, args, { encoding: 'utf8', timeout, env }, (e, stdout, stderr) => {
      const exited = typeof e?.code === 'number';
      const error = !e || exited ? undefined : e.killed ? { message: `no answer in ${timeout} ms`, code: 'ETIMEDOUT' } : { message: e.code || e.signal, code: e.code };
      try { resolve(answer(args, { status: exited ? e.code : 0, stdout, stderr, error })); } catch (err) { reject(err); }
    });
    child.stdin?.end();
  });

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

  return { cli, read, version, subscribe, socketPath };
}

module.exports = { makeHerdr, socketPathFor, sessionOfSocket, nodeSession, checkSession, configFor, HerdrError };
