'use strict';
const { WebSocketServer } = require('ws');

const PING_MS = 20_000;
// Events after which a node's desired state changed. A move names the old node in data.changes.node_id.old;
// channel_* edits name the agent's node. Report-driven events (channel_attached, …) are not here, except the
// ones a report's agent_changes write (adopted, reports_to_changed, agent_retired): the node waits for those.
const PUSH_TYPES = new Set(['agent_created', 'agent_changed', 'agent_retired', 'adopted', 'session_recorded',
  'channel_added', 'channel_changed', 'channel_removed', 'reports_to_changed']);
const CLOSE_POLICY = 1008;
const CLOSE_REPLACED = 4000;

function reject(socket, status, text) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

// The node connection (spec §8.2). auth(req) → resolvePrincipal result or null.
function attachNodeHub(httpServer, { model, auth, pingMs = PING_MS }) {
  const wss = new WebSocketServer({ noServer: true });
  const conns = new Map(); // nodeId → ws (the current connection only)

  function push(nodeId) {
    const ws = conns.get(nodeId);
    if (ws && ws.helloDone && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'desired', ...model.desiredFor(nodeId) }));
  }

  // Coalesce: several events from one commit push once per node, after the commit.
  const due = new Set();
  function schedule(nodeId) {
    if (!nodeId || due.has(nodeId)) return;
    due.add(nodeId);
    queueMicrotask(() => { due.delete(nodeId); push(nodeId); });
  }
  const unsubscribe = model.subscribe((e) => {
    if (!PUSH_TYPES.has(e.type)) return;
    schedule(e.node_id);
    schedule(e.data?.changes?.node_id?.old);
  });

  function closeWith(ws, error, detail) {
    ws.send(JSON.stringify({ type: 'error', error, detail }));
    ws.close(CLOSE_POLICY, error);
  }

  function onFrame(ws, nodeId, credentialId, raw) {
    if (!model.credentialValid(credentialId)) return closeWith(ws, 'revoked', 'token revoked or principal disabled');
    let frame;
    try { frame = JSON.parse(raw); } catch { return closeWith(ws, 'bad_frame', 'frame is not JSON'); }
    if (!ws.helloDone && frame?.type !== 'hello') return closeWith(ws, 'hello_required', 'first frame must be hello');
    switch (frame?.type) {
      case 'hello':
        model.nodeConnected(nodeId, frame);
        ws.helloDone = true;
        return push(nodeId);
      case 'report': return model.applyReport(nodeId, frame);
      case 'ack': return model.touchNode(nodeId);
      default: return closeWith(ws, 'bad_frame', `unknown frame type ${frame?.type}`);
    }
  }

  function onConnection(ws, who) {
    const nodeId = who.principal.id;
    const previous = conns.get(nodeId);
    conns.set(nodeId, ws);
    if (previous) previous.close(CLOSE_REPLACED, 'replaced');
    ws.lastPong = Date.now();
    ws.on('pong', () => { ws.lastPong = Date.now(); });
    ws.on('message', (raw) => {
      try { onFrame(ws, nodeId, who.credential.id, raw.toString()); } catch (e) {
        console.error('node frame failed', e);
        closeWith(ws, 'bad_frame', e.message);
      }
    });
    ws.on('close', () => {
      if (conns.get(nodeId) !== ws) return; // replaced: the new connection owns the node now
      conns.delete(nodeId);
      model.nodeDisconnected(nodeId);
    });
  }

  httpServer.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://rostr').pathname !== '/v1/node') return reject(socket, 404, 'Not Found');
    const who = auth(req);
    if (!who || who.principal.type !== 'node') return reject(socket, 401, 'Unauthorized');
    return wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, who));
  });

  // Ping every interval; a connection that has not answered for two intervals is dropped.
  const timer = setInterval(() => {
    for (const ws of conns.values()) {
      if (Date.now() - ws.lastPong > 2 * pingMs) ws.terminate();
      else ws.ping();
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
