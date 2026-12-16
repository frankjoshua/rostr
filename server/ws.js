'use strict';
const { WebSocketServer } = require('ws');
const { PROTOCOL } = require('../shared/protocol');

const PING_MS = 20_000;
// A move names the old node in data.changes.node_id.old (or data.old_node_id on rebind).
const PUSH_TYPES = new Set(['agent_created', 'agent_changed', 'agent_rebound', 'agent_retired', 'agent_restored', 'adopted', 'session_recorded',
  'channel_added', 'channel_changed', 'channel_removed', 'reports_to_changed', 'slept', 'woke']);
const CLOSE_POLICY = 1008;
const CLOSE_REPLACED = 4000;

function reject(socket, status, text) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

// A report of a few hundred agents is well under 1 MiB; ws's own default would let one node make the server parse 100 MiB.
const MAX_FRAME = 8 << 20;

// The node connection (spec §8.2). auth(req) → resolvePrincipal result or null.
function attachNodeHub(httpServer, { model, auth, pingMs = PING_MS }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const conns = new Map(); // nodeId → ws (the current connection only)

  function push(nodeId) {
    const ws = conns.get(nodeId);
    if (!ws || !ws.helloDone || ws.readyState !== ws.OPEN) return;
    try { ws.send(JSON.stringify({ type: 'desired', ...model.desiredFor(nodeId) })); } catch (e) { console.error('node push failed', e); }
  }

  // Coalesce: several events from one commit push once per node, after the commit.
  const due = new Set();
  function schedule(nodeId) {
    if (!nodeId || due.has(nodeId)) return;
    due.add(nodeId);
    queueMicrotask(() => { due.delete(nodeId); push(nodeId); });
  }
  const unsubscribe = model.subscribe((e) => {
    // A revoked node token loses its connection at once, not at its next frame.
    if (e.type === 'credential_revoked') {
      for (const ws of conns.values()) if (ws.credentialId === e.data?.credential_id) closeWith(ws, 'revoked', 'token revoked or principal disabled');
    }
    if (e.type === 'sleep_after_changed') {
      const targets = e.space_id ? model.nodesForSpace(e.space_id) : [...conns.keys()];
      for (const nodeId of targets) schedule(nodeId);
      return;
    }
    if (!PUSH_TYPES.has(e.type)) return;
    schedule(e.node_id);
    schedule(e.data?.changes?.node_id?.old ?? e.data?.old_node_id);
  });

  function closeWith(ws, error, detail) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'error', error, detail }));
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(CLOSE_POLICY, error);
  }

  function onFrame(ws, nodeId, credentialId, raw) {
    if (!model.credentialValid(credentialId)) return closeWith(ws, 'revoked', 'token revoked or principal disabled');
    let frame;
    try { frame = JSON.parse(raw); } catch { return closeWith(ws, 'bad_frame', 'frame is not JSON'); }
    if (!ws.helloDone && frame?.type !== 'hello') return closeWith(ws, 'hello_required', 'first frame must be hello');
    switch (frame?.type) {
      case 'hello':
        if (frame.protocol !== PROTOCOL) {
          return closeWith(ws, 'protocol', `this server speaks node protocol ${PROTOCOL}; update rostr on this computer`);
        }
        model.nodeConnected(nodeId, frame);
        ws.helloDone = true;
        return push(nodeId);
      case 'report':
        if (frame.report_id != null && (!Number.isSafeInteger(frame.report_id) || frame.report_id < 1)) return closeWith(ws, 'bad_frame', 'invalid report_id');
        const activityChanged = model.applyReport(nodeId, frame);
        if (activityChanged === null) return schedule(nodeId);
        if (activityChanged) schedule(nodeId);
        if (frame.report_id != null && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'report_ack', report_id: frame.report_id }));
        return undefined;
      case 'ack': return model.touchNode(nodeId);
      default: return closeWith(ws, 'bad_frame', `unknown frame type ${frame?.type}`);
    }
  }

  function onConnection(ws, who) {
    const nodeId = who.principal.id;
    const previous = conns.get(nodeId);
    conns.set(nodeId, ws);
    if (previous) previous.close(CLOSE_REPLACED, 'replaced');
    ws.credentialId = who.credential.id;
    ws.lastPong = Date.now();
    ws.on('pong', () => { ws.lastPong = Date.now(); });
    // ws reports protocol violations and oversized frames here and then closes; unheard, the event would end the server.
    ws.on('error', (e) => console.error(`node ${nodeId} socket error: ${e.message}`));
    ws.on('message', (raw) => {
      if (conns.get(nodeId) !== ws) return; // replaced: its late frames are not this node's word any more
      try { onFrame(ws, nodeId, who.credential.id, raw.toString()); } catch (e) {
        console.error('node frame failed', e);
        closeWith(ws, 'bad_frame', 'the frame could not be applied');
      }
    });
    ws.on('close', () => {
      if (conns.get(nodeId) !== ws) return; // replaced: the new connection owns the node now
      conns.delete(nodeId);
      model.nodeDisconnected(nodeId);
    });
  }

  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      if (!URL.canParse(req.url, 'http://rostr')) return reject(socket, 400, 'Bad Request');
      if (new URL(req.url, 'http://rostr').pathname !== '/v1/node') return reject(socket, 404, 'Not Found');
      const who = auth(req);
      if (!who || who.principal.type !== 'node') return reject(socket, 401, 'Unauthorized');
      if (!model.scopeAllows(who, 'manage')) return reject(socket, 403, 'Forbidden');
      return wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, who));
    } catch (e) {
      console.error('node upgrade failed', e);
      return reject(socket, 500, 'Internal Server Error');
    }
  });

  // Ping every interval; a connection that has not answered for two intervals is dropped.
  const timer = setInterval(() => {
    for (const ws of conns.values()) {
      if (Date.now() - ws.lastPong > 2 * pingMs) ws.terminate();
      else if (ws.readyState === ws.OPEN) ws.ping();
    }
  }, pingMs);
  timer.unref();

  function close() {
    clearInterval(timer);
    unsubscribe();
    for (const ws of conns.values()) ws.terminate();
    conns.clear();
    wss.close();
  }

  return { push, close };
}

module.exports = { attachNodeHub };
