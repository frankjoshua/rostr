'use strict';
const WebSocket = require('ws');

const RETRY = { minMs: 1_000, maxMs: 60_000 }; // spec §8.2: 1 s → 60 s with jitter
const SILENCE_MS = 60_000;                       // server pings every 20 s; a minute of nothing = dead link
const REPLACED = 4000;                           // server: a newer connection with this node token took over

// Exponential with jitter: a random delay in the upper half of min·2^attempt, capped at max.
function retryDelay(attempt, { minMs, maxMs } = RETRY, rand = Math.random) {
  const ceiling = Math.min(maxMs, minMs * 2 ** attempt);
  return Math.round(ceiling / 2 + (rand() * ceiling) / 2);
}

// The node's one connection to the server (spec §8.2), reconnecting until close() or a fatal answer.
// hello() builds the first frame on every (re)connect. send(frame, onSent) queues the latest frame of each type.
// The retry delay starts over once the server has answered a hello with the desired state: one that takes the
// connection and then refuses the hello (another node protocol) is redialled ever more slowly, up to a minute.
// For reports, onSent fires only after the server confirms its commit; an unconfirmed report is resent on reconnect.
// Fatal (no reconnect, onFatal(err)): HTTP 401/403 at upgrade, an `error` frame `revoked`, close 4000.
function connect({ url, token, hello, onDesired, onFatal = () => {}, log = () => {}, retry = RETRY, silenceMs = SILENCE_MS }) {
  const pending = new Map(); // type → { frame, onSent }
  let ws = null, attempt = 0, retryTimer = null, silenceTimer = null, stopped = false, reportId = 0, unconfirmed = null;

  function open() {
    ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 10_000 });
    const sock = ws;
    sock.on('open', () => {
      log(`connected to ${url}`);
      write(sock, hello());
      for (const [type, p] of pending) { pending.delete(type); write(sock, p.frame, p.onSent); }
      alive(sock);
    });
    sock.on('ping', () => alive(sock));
    sock.on('message', (data) => { alive(sock); receive(data); });
    sock.on('error', (e) => {
      const status = /Unexpected server response: (\d+)/.exec(e.message)?.[1];
      if (status === '403') stop(new Error('server refused the node token (HTTP 403): use the main rostr server URL in the node config, not the Tailscale sign-in URL; if already on the main URL, check the node token'));
      else if (status === '401') stop(new Error('server refused the node token (HTTP 401)'));
      else log(`link error: ${e.message}`);
    });
    sock.on('close', (code, reason) => {
      clearTimeout(silenceTimer);
      if (unconfirmed && !pending.has('report')) pending.set('report', unconfirmed);
      unconfirmed = null;
      if (stopped) return;
      if (code === REPLACED) return stop(new Error('replaced by a newer connection for this node'));
      const delay = retryDelay(attempt++, retry);
      log(`disconnected (${code}${reason.length ? ` ${reason}` : ''}); retry in ${delay} ms`);
      retryTimer = setTimeout(open, delay);
    });
  }

  function receive(data) {
    let frame;
    try { frame = JSON.parse(data); } catch { return log('ignored a non-JSON frame'); }
    if (frame.type === 'desired') { attempt = 0; onDesired(frame); }
    else if (frame.type === 'report_ack' && unconfirmed?.frame.report_id === frame.report_id) {
      const done = unconfirmed;
      unconfirmed = null;
      done.onSent?.();
    }
    else if (frame.type === 'error') {
      log(`server error: ${frame.error}${frame.detail ? ` (${JSON.stringify(frame.detail)})` : ''}`);
      if (frame.error === 'revoked') stop(new Error('node token revoked'));
    }
  }

  function alive(sock) {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => { log('no frame or ping for a minute; reconnecting'); sock.terminate(); }, silenceMs);
  }

  function write(sock, frame, onSent) {
    if (frame.type === 'report' && onSent) {
      frame = { ...frame, report_id: ++reportId };
      unconfirmed = { frame, onSent };
    }
    sock.send(JSON.stringify(frame), (err) => {
      if (!err && frame.report_id === undefined) onSent?.();
      else if (err && !pending.has(frame.type) && frame.type !== 'hello') pending.set(frame.type, { frame, onSent });
    });
  }

  function stop(err) {
    if (stopped) return;
    stopped = true;
    clearTimeout(retryTimer); clearTimeout(silenceTimer);
    ws?.terminate();
    if (err) { log(`link stopped: ${err.message}`); onFatal(err); }
  }

  open();
  return {
    send(frame, onSent) {
      if (ws?.readyState === WebSocket.OPEN) write(ws, frame, onSent);
      else pending.set(frame.type, { frame, onSent });
    },
    close: () => stop(null),
    get connected() { return ws?.readyState === WebSocket.OPEN; },
  };
}

module.exports = { connect, retryDelay };
