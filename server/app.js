'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { resolvePrincipal } = require('./auth');
const { subjectFor } = require('./model/access');
const { STATUS, RostrError, fail } = require('./model/errors');
const { TOKENS } = require('./model/usage');
const { eventSeq } = require('./model/nodes');

const MAX_BODY = 1_000_000;
const SSE_KEEPALIVE_MS = 25_000; // below the proxy read timeout (spec §11: ≥ 120 s)
const SSE_REPLAY_PAGE = 500;     // events replayed per turn of the event loop
const SSE_BUFFER_MAX = 4 << 20;  // bytes queued for a reader that is not reading, before it is cut off

function preferenceRevision(header) {
  if (header === undefined) return undefined;
  const match = /^("?)([1-9]\d*)\1$/.exec(header);
  const revision = Number(match?.[2]);
  if (!Number.isSafeInteger(revision)) fail('bad_request', 'If-Match must be one positive integer revision');
  return revision;
}

// [method, path, handler, success status]. Handlers get {caller, params, query, body, ifMatch} and return the JSON body.
function routes(model) {
  return [
    ['GET', '/v1/me', ({ caller }) => model.me(caller)],
    ['GET', '/v1/me/preferences/:app', ({ caller, params }) => model.getPreferences(caller, params.app)],
    ['PUT', '/v1/me/preferences/:app', ({ caller, params, body, ifMatch }) => model.setPreferences(caller, params.app, body, preferenceRevision(ifMatch))],
    ['GET', '/v1/spaces', ({ caller }) => model.listSpaces(caller)],
    ['POST', '/v1/spaces', ({ caller, body }) => model.createSpace(caller, body), 201],
    ['GET', '/v1/spaces/:ref/sleep-after', ({ caller, params }) => model.getSpaceSleepSettings(caller, params.ref)],
    ['PUT', '/v1/spaces/:ref/sleep-after', ({ caller, params, body }) => model.setSpaceSleepSettings(caller, params.ref, body)],
    ['GET', '/v1/settings/sleep-after', () => model.getSleepSettings()],
    ['PUT', '/v1/settings/sleep-after', ({ caller, body }) => model.setSleepSettings(caller, body)],
    ['GET', '/v1/schedules', ({ caller, query }) => model.listSchedules(caller, query)],
    ['POST', '/v1/schedules', ({ caller, body }) => model.createSchedule(caller, body), 201],
    ['GET', '/v1/schedules/:id', ({ caller, params }) => model.getSchedule(caller, params.id)],
    ['PATCH', '/v1/schedules/:id', ({ caller, params, body }) => model.updateSchedule(caller, params.id, body)],
    ['DELETE', '/v1/schedules/:id', ({ caller, params }) => model.removeSchedule(caller, params.id), 204],
    ['GET', '/v1/agents', ({ caller, query }) => model.listAgents(caller, query)],
    ['POST', '/v1/agents', ({ caller, body }) => model.createAgent(caller, body), 201],
    ['POST', '/v1/agents/adopt', ({ caller, body }) => model.adoptAgent(caller, body), 201],
    ['GET', '/v1/agents/:ref', ({ caller, params }) => model.getAgent(caller, params.ref)],
    ['PUT', '/v1/agents/:ref', ({ caller, params, body }) => model.updateAgent(caller, params.ref, body, { replace: true })],
    ['PATCH', '/v1/agents/:ref', ({ caller, params, body }) => model.updateAgent(caller, params.ref, body)],
    ['POST', '/v1/agents/:ref/retire', ({ caller, params }) => model.retireAgent(caller, params.ref)],
    ['POST', '/v1/agents/:ref/wake', ({ caller, params }) => model.wakeAgent(caller, params.ref)],
    ['POST', '/v1/agents/:ref/rebind', ({ caller, params, body }) => model.rebindAgent(caller, params.ref, body)],
    ['GET', '/v1/agents/:ref/contact', ({ caller, params, query }) => model.contact(caller, params.ref, query.type || null)],
    ['POST', '/v1/agents/:ref/channels', ({ caller, params, body }) => model.addChannel(caller, params.ref, body), 201],
    ['PUT', '/v1/agents/:ref/channels/:id', ({ caller, params, body }) => model.updateChannel(caller, params.ref, params.id, body)],
    ['DELETE', '/v1/agents/:ref/channels/:id', ({ caller, params }) => model.removeChannel(caller, params.ref, params.id), 204],
    ['GET', '/v1/nodes', ({ caller }) => model.listNodes(caller)],
    ['POST', '/v1/nodes', ({ caller, body }) => model.createNode(caller, body), 201],
    ['GET', '/v1/nodes/:id', ({ caller, params }) => model.getNode(caller, params.id)],
    ['POST', '/v1/tokens', ({ caller, body }) => model.createToken(caller, body), 201],
    ['DELETE', '/v1/tokens/:id', ({ caller, params }) => model.revokeToken(caller, params.id), 204],
    ['POST', '/v1/principals', ({ caller, body }) => model.createPrincipal(caller, body), 201],
    ['PUT', '/v1/principals/:id/tailscale', ({ caller, params, body }) => model.linkTailscale(caller, params.id, body)],
    ['DELETE', '/v1/principals/:id/tailscale', ({ caller, params }) => model.unlinkTailscale(caller, params.id), 204],
    ['GET', '/v1/grants', ({ caller, query }) => model.listGrants(caller, query.object)],
    ['POST', '/v1/grants', ({ caller, body }) => model.issueGrant(caller, body), 201],
    ['DELETE', '/v1/grants/:id', ({ caller, params }) => model.revokeGrant(caller, params.id), 204],
    ['GET', '/v1/events', ({ caller, query }) => model.visibleEvents(caller, query)],
    ['GET', '/v1/usage', ({ caller, query }) => model.listUsage(caller, query)],
    ['GET', '/v1/limits', ({ caller }) => model.listLimits(caller)],
  ].map(([method, path, handler, status = 200]) => {
    const keys = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    return { method, path, re, keys, handler, status };
  });
}

// Past MAX_BODY the rest is read and dropped, so the 400 reaches the client; `closeAfter` then ends the connection.
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on('data', (c) => {
      if (!chunks) return;
      size += c.length;
      if (size <= MAX_BODY) return chunks.push(c);
      chunks = null;
      return reject(Object.assign(new RostrError('bad_request', 'body too large'), { closeAfter: true }));
    });
    req.on('end', () => {
      if (!chunks) return;
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); } catch { reject(new RostrError('bad_request', 'body is not JSON')); }
    });
    req.on('error', reject);
  });
}

// GET /metrics: the model's figures as Prometheus text (spec §9).
const label = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labels = (o) => `{${Object.entries(o).map(([k, v]) => `${k}="${label(v)}"`).join(',')}}`;
// The usage totals are gauges: retention drops old buckets, so they are not monotonic counters.
function prometheus({ agents, nodes, channels, usage }) {
  const series = (name, rows, value, keys) => [`# TYPE ${name} gauge`, ...rows.map((r) => `${name}${labels(Object.fromEntries(keys.map((k) => [k, r[k]])))} ${value(r)}`)];
  return `${[
    ...series('rostr_agent_up', agents, (a) => (a.up ? 1 : 0), ['space', 'agent_id', 'name', 'node', 'kind']),
    ...series('rostr_node_connected', nodes, (n) => (n.connected ? 1 : 0), ['node']),
    ...series('rostr_node_last_seen_seconds', nodes, (n) => n.last_seen_seconds, ['node']),
    ...series('rostr_conflicts', nodes, (n) => n.conflicts, ['node']),
    ...series('rostr_untracked', nodes, (n) => n.untracked, ['node']),
    ...series('rostr_channels', channels, (c) => c.count, ['type', 'state']),
    ...series('rostr_usage_tokens_total', usage.flatMap((u) => TOKENS.map((type) => ({ ...u, type, value: u[type] }))), (u) => u.value, ['space', 'agent', 'role', 'type']),
    ...series('rostr_usage_cost_usd_total', usage, (u) => u.cost, ['space', 'agent', 'role']),
  ].join('\n')}\n`;
}

// `tailscale`: this server is the Tailscale listener (ROSTR_TAILSCALE_PORT), where Tailscale-User-Login identifies callers.
function createApp({ db, model, opts = {} }) {
  const { tailscale = false, corsOrigins = [], healthDetail = true, clock = Date.now } = opts;
  const table = routes(model);

  const corsHeaders = (req) => (corsOrigins.includes(req.headers.origin) ? {
    'access-control-allow-origin': req.headers.origin, vary: 'Origin',
    'access-control-allow-headers': 'authorization, content-type, if-match', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  } : {});

  function send(req, res, status, body) {
    const headers = corsHeaders(req);
    if (status === 204 || body === undefined) { res.writeHead(status, headers); return res.end(); }
    // no-store: answers carry tokens (once) and per-caller views.
    res.writeHead(status, { ...headers, 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    return res.end(JSON.stringify(body));
  }

  // SSE of the event log as this caller may see it. ?since= (or Last-Event-ID) replays from that seq first.
  // Usage frames are live only: no id, never stored or replayed.
  function stream(req, res, caller, query) {
    const from = query.since ?? req.headers['last-event-id'];
    let since = eventSeq(from ?? 0);
    res.writeHead(200, { ...corsHeaders(req), 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no', connection: 'keep-alive' });
    res.write(': rostr\n\n');
    let who = caller;
    let replaying = from != null;
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      unsubscribe(); unsubscribeUsage(); clearInterval(keepalive);
      res.end();
    };
    // A reader that stopped reading is cut off, not buffered for: it reconnects with Last-Event-ID.
    const write = (text) => {
      if (!open) return;
      if (res.writableLength > SSE_BUFFER_MAX) { close(); res.destroy(); } else res.write(text);
    };
    const event = (e) => write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    // One page per turn of the event loop, waiting for the socket to drain: a long replay never stalls the server.
    // Live events wait meanwhile; the replay reaches them, and ends at the first page that finds nothing new.
    function replay() {
      if (!open) return;
      let page;
      try { page = model.visibleEvents(who, { since, limit: SSE_REPLAY_PAGE }); } catch (e) { console.error('stream replay failed', e); return close(); }
      page.events.forEach(event);
      if (page.next === since) { replaying = false; return; }
      since = page.next;
      if (res.writableNeedDrain) res.once('drain', replay); else setImmediate(replay);
    }
    // Access follows grants and revocations as they happen, not as they were when the stream opened.
    const unsubscribe = model.subscribe((e) => {
      if (e.type === 'credential_revoked' && e.data?.credential_id === who.credential.id) return close();
      if (e.type === 'grant_issued' || e.type === 'grant_revoked') who = { ...who, subject: subjectFor(db, who.principal.id, who.credential.scope) };
      if (replaying || e.seq <= since) return undefined;
      since = e.seq;
      const seen = model.eventFor(who, e);
      return seen && event(seen);
    });
    const unsubscribeUsage = model.subscribeUsage((frame) => {
      const visible = model.usageFrameFor(who, frame);
      if (visible) write(`event: usage\ndata: ${JSON.stringify(visible)}\n\n`);
    });
    const keepalive = setInterval(() => {
      try { if (model.credentialValid(who.credential.id)) write(': ping\n\n'); else close(); }
      catch (e) { console.error('stream keepalive failed', e); close(); }
    }, SSE_KEEPALIVE_MS);
    req.on('close', close);
    res.on('error', close);
    if (replaying) replay();
  }

  // Static files read per request, so an edit shows without a restart; not_found when the image ships without them.
  // The status page (web/index.html) is a static page that calls the API as the Tailscale caller or with the user's token.
  function statusPage(res) {
    let html;
    try { html = fs.readFileSync(path.join(__dirname, '../web/index.html')); } catch { fail('not_found', 'no status page in this install'); }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    });
    res.end(html);
  }

  // The API contract (openapi.yaml at the repo root).
  function openApi(req, res) {
    let yaml;
    try { yaml = fs.readFileSync(path.join(__dirname, '../openapi.yaml')); } catch { fail('not_found', 'no openapi.yaml in this install'); }
    res.writeHead(200, { ...corsHeaders(req), 'content-type': 'application/yaml', 'cache-control': 'no-cache' });
    res.end(yaml);
  }

  async function handle(req, res) {
    if (!URL.canParse(req.url, 'http://rostr')) fail('bad_request', 'malformed URL');
    const url = new URL(req.url, 'http://rostr');
    const query = Object.fromEntries(url.searchParams);
    if (req.method === 'OPTIONS') return send(req, res, 204);
    if (req.method === 'GET' && url.pathname === '/health') return send(req, res, 200, model.health({ detail: healthDetail }));
    if (req.method === 'GET' && url.pathname === '/metrics') {
      const text = prometheus(model.metrics());   // before the header: a failure here must still answer 500
      res.writeHead(200, { ...corsHeaders(req), 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      return res.end(text);
    }
    if (req.method === 'GET' && url.pathname === '/') return statusPage(res);
    if (req.method === 'GET' && url.pathname === '/openapi.yaml') return openApi(req, res);
    if (!url.pathname.startsWith('/v1/')) fail('not_found', 'no such route');
    const caller = resolvePrincipal(req, db, { tailscale, clock });
    if (!caller) fail('unauthorized', 'missing or invalid credential');
    if (caller.principal.type === 'node') fail('forbidden', 'node tokens only open /v1/node');
    // A Tailscale identity rides on every request the browser makes, so a page on another site must not post as the
    // person: POST bodies must be JSON, which another origin cannot send without CORS approval (PUT/PATCH/DELETE likewise).
    if (caller.credential.provider === 'tailscale' && req.method === 'POST' && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
      fail('bad_request', 'send POST bodies as application/json');
    }
    if (req.method === 'GET' && url.pathname === '/v1/stream') return stream(req, res, caller, query);
    for (const r of table) {
      const match = r.method === req.method && r.re.exec(url.pathname);
      if (!match) continue;
      let params;
      try { params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(match[i + 1])])); } catch { fail('bad_request', 'malformed path'); }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : undefined;
      if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body))) fail('bad_request', 'body must be a JSON object');
      return send(req, res, r.status, r.handler({ caller, params, query, body, ifMatch: req.headers['if-match'] }));
    }
    return fail('not_found', 'no such route');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!(e instanceof RostrError)) console.error(e);
      if (res.headersSent) return res.destroy();
      if (e.closeAfter) { res.setHeader('connection', 'close'); res.once('finish', () => req.destroy()); }
      if (e instanceof RostrError) return send(req, res, STATUS[e.code] || 400, { error: e.code, detail: e.detail, ...e.extra });
      return send(req, res, 500, { error: 'internal', detail: 'internal error' });
    });
  });
}

module.exports = { createApp, routes };
