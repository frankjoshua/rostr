'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { resolvePrincipal } = require('./auth');
const { STATUS, RostrError, fail } = require('./model/errors');
const { TOKENS } = require('./model/usage');

const MAX_BODY = 1_000_000;
const SSE_KEEPALIVE_MS = 25_000; // below the proxy read timeout (spec §11: ≥ 120 s)

// [method, path, handler, success status]. Handlers get {caller, params, query, body} and return the JSON body.
function routes(model) {
  return [
    ['GET', '/v1/me', ({ caller }) => model.me(caller)],
    ['GET', '/v1/spaces', ({ caller }) => model.listSpaces(caller)],
    ['POST', '/v1/spaces', ({ caller, body }) => model.createSpace(caller, body), 201],
    ['GET', '/v1/schedules', ({ caller, query }) => model.listSchedules(caller, query)],
    ['POST', '/v1/schedules', ({ caller, body }) => model.createSchedule(caller, body), 201],
    ['GET', '/v1/schedules/:id', ({ caller, params }) => model.getSchedule(caller, params.id)],
    ['PATCH', '/v1/schedules/:id', ({ caller, params, body }) => model.updateSchedule(caller, params.id, body)],
    ['GET', '/v1/agents', ({ caller, query }) => model.listAgents(caller, query)],
    ['POST', '/v1/agents', ({ caller, body }) => model.createAgent(caller, body), 201],
    ['POST', '/v1/agents/adopt', ({ caller, body }) => model.adoptAgent(caller, body), 201],
    ['GET', '/v1/agents/:ref', ({ caller, params }) => model.getAgent(caller, params.ref)],
    ['PUT', '/v1/agents/:ref', ({ caller, params, body }) => model.updateAgent(caller, params.ref, body, { replace: true })],
    ['PATCH', '/v1/agents/:ref', ({ caller, params, body }) => model.updateAgent(caller, params.ref, body)],
    ['POST', '/v1/agents/:ref/retire', ({ caller, params }) => model.retireAgent(caller, params.ref)],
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
  ].map(([method, path, handler, status = 200]) => {
    const keys = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    return { method, path, re, keys, handler, status };
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new RostrError('bad_request', 'body too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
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
    'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  } : {});

  function send(req, res, status, body) {
    const headers = corsHeaders(req);
    if (status === 204 || body === undefined) { res.writeHead(status, headers); return res.end(); }
    res.writeHead(status, { ...headers, 'content-type': 'application/json' });
    return res.end(JSON.stringify(body));
  }

  // SSE of the event log, filtered per caller. ?since= (or Last-Event-ID) replays from that seq first.
  // Usage frames are live only: no id, never stored or replayed.
  function stream(req, res, caller, query) {
    res.writeHead(200, { ...corsHeaders(req), 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': rostr\n\n');
    const write = (e) => res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    const from = query.since ?? req.headers['last-event-id'];
    let since = Number(from) || 0;
    if (from != null) {
      for (;;) {
        const page = model.visibleEvents(caller, { since, limit: 1000 });
        page.events.forEach(write);
        if (page.next === since) break;
        since = page.next;
      }
    }
    // ponytail: visibility uses the caller's grants as of connecting; reconnect to pick up new grants.
    const unsubscribe = model.subscribe((e) => { if (e.seq > since && model.eventVisible(caller, e)) write(e); });
    const unsubscribeUsage = model.subscribeUsage((frame) => {
      const visible = model.usageFrameFor(caller, frame);
      if (visible) res.write(`event: usage\ndata: ${JSON.stringify(visible)}\n\n`);
    });
    const keepalive = setInterval(() => res.write(': ping\n\n'), SSE_KEEPALIVE_MS);
    req.on('close', () => { unsubscribe(); unsubscribeUsage(); clearInterval(keepalive); });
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
    const url = new URL(req.url, 'http://rostr');
    const query = Object.fromEntries(url.searchParams);
    if (req.method === 'OPTIONS') return send(req, res, 204);
    if (req.method === 'GET' && url.pathname === '/health') return send(req, res, 200, model.health({ detail: healthDetail }));
    if (req.method === 'GET' && url.pathname === '/metrics') {
      res.writeHead(200, { ...corsHeaders(req), 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      return res.end(prometheus(model.metrics()));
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
      return send(req, res, r.status, r.handler({ caller, params, query, body }));
    }
    return fail('not_found', 'no such route');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof RostrError) return send(req, res, STATUS[e.code] || 400, { error: e.code, detail: e.detail, ...e.extra });
      console.error(e);
      return send(req, res, 500, { error: 'internal', detail: 'internal error' });
    });
  });
}

module.exports = { createApp, routes };
