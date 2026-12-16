const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('./db');
const { createModel } = require('./model');
const { createApp } = require('./app');

let server, base, model, boot, office;
test.before(async () => {
  const db = openDb(':memory:');
  model = createModel(db);
  boot = model.init({ owner: 'alice', spaces: [{ slug: 'personal', name: 'Personal' }, { slug: 'work', name: 'Work' }] });
  server = createApp({ db, model, opts: { corsOrigins: ['https://front.example'] } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  office = (await call('POST', '/v1/nodes', { name: 'workstation', ssh_target: 'alice@workstation' })).body;
});
test.after(() => { server.closeAllConnections(); server.close(); });

async function call(method, path, body, token = boot.token, headers = {}) {
  const res = await fetch(base + path, {
    method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
  const text = await res.text();
  const json = (res.headers.get('content-type') || '').includes('json');
  return { status: res.status, headers: res.headers, body: json && text ? JSON.parse(text) : text };
}
const agentBody = (o = {}) => ({ space: 'work', name: 'CIO', kind: 'omp', node: office.id, profile: 'omp', cwd: '/a/cio', ...o });

test('/v1 needs a credential: 401 without or with a bad token; node tokens are refused on REST', async () => {
  assert.equal((await call('GET', '/v1/me', undefined, null)).status, 401);
  const bad = await call('GET', '/v1/agents', undefined, 'rostr_nope');
  assert.equal(bad.status, 401);
  assert.deepEqual(bad.body, { error: 'unauthorized', detail: 'missing or invalid credential' });
  assert.equal((await call('GET', '/v1/agents', undefined, office.token)).status, 403);
});

test('/health and /metrics need no credential', async () => {
  const h = await call('GET', '/health', undefined, null);
  assert.equal(h.status, 200);
  assert.ok(['ok', 'degraded', 'critical'].includes(h.body.status));
  const m = await call('GET', '/metrics', undefined, null);
  assert.equal(m.status, 200);
  assert.match(m.body, /# TYPE rostr_node_connected gauge\nrostr_node_connected\{node="workstation"\} 0\n/);
});

test('GET /v1/me and /v1/spaces', async () => {
  const me = await call('GET', '/v1/me');
  assert.equal(me.body.principal.id, boot.principal_id);
  const spaces = await call('GET', '/v1/spaces');
  assert.deepEqual(spaces.body.spaces.map((s) => s.slug), ['personal', 'work']);
});

test('preferences belong to one principal and app, even for viewer tokens and conflicts', async () => {
  const path = '/v1/me/preferences/map_2-dark';
  const viewer = (await call('POST', '/v1/principals', { type: 'person', name: 'reader', scope: 'viewer' })).body.token;
  const second = (await call('POST', '/v1/tokens', { scope: 'viewer' }, viewer.token)).body.token;
  const get = (token, app = path) => call('GET', app, undefined, token);
  const put = (token, value, headers) => call('PUT', path, { value }, token, headers);
  assert.equal((await get(null)).status, 401);
  assert.equal((await put(office.token, {})).status, 403);
  assert.equal((await get(viewer.token)).status, 404);
  const match = { 'if-match': '1' };
  assert.equal((await put(viewer.token, {}, match)).status, 404);
  const before = (await call('GET', '/v1/events')).body.next;
  const value = { theme: 'dark', rules: [{ tokens: ['custom', null] }] };
  const created = await put(viewer.token, value);
  assert.equal(created.status, 200);
  assert.equal(created.body.revision, 1);
  assert.deepEqual(created.body.value, value);
  assert.deepEqual((await get(second)).body, created.body);
  assert.equal((await get(second, `${path}-other`)).status, 404);
  assert.equal((await get(boot.token)).status, 404);
  assert.equal((await put(boot.token, {}, match)).status, 404);
  assert.equal((await put(boot.token, {})).status, 200);
  const duplicate = await put(second, {});
  assert.equal(duplicate.status, 409);
  assert.deepEqual(duplicate.body.value, value);
  assert.equal(duplicate.body.revision, 1);

  const saved = await put(second, { lighter: true }, match);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.revision, 2);
  assert.deepEqual(saved.body.value, { lighter: true });
  const stale = await put(viewer.token, value, match);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.revision, 2);
  assert.deepEqual(stale.body.value, saved.body.value);
  assert.deepEqual((await get(viewer.token)).body, saved.body);
  assert.deepEqual((await get(boot.token)).body.value, {});
  assert.equal((await call('GET', `/v1/events?since=${before}`)).body.next, before);
  await call('DELETE', `/v1/tokens/${viewer.id}`, undefined, viewer.token);
  assert.equal((await get(viewer.token)).status, 401);
  assert.deepEqual((await get(second)).body, saved.body);
});

test('preferences validate the app, document, UTF-8 byte limit and a single revision', async () => {
  const basePath = '/v1/me/preferences/';
  const path = basePath + 'a'.repeat(32);
  for (const app of ['App', '_app', '1app', 'a%2Fb', 'a'.repeat(33)]) {
    assert.equal((await call('GET', basePath + app)).status, 400);
    assert.equal((await call('PUT', basePath + app, { value: {} })).status, 400);
  }
  for (const body of [{}, { value: null }, { value: [] }, { value: 'text' }, { value: {}, principal_id: office.id }]) {
    assert.equal((await call('PUT', path, body)).status, 400);
  }
  const value = { x: 'é'.repeat((65536 - Buffer.byteLength('{"x":""}')) / 2) };
  assert.equal((await call('PUT', path, { value })).status, 200);
  const replace = (revision, next) => call('PUT', path, { value: next }, boot.token, { 'if-match': revision });
  assert.equal((await replace('1', { x: `${value.x}!` })).status, 400);
  for (const bad of ['', '*', '0', '-1', '1.0', '1, 2', '"1', 'W/"1"', '9007199254740992']) {
    assert.equal((await replace(bad, {})).status, 400);
  }
  assert.deepEqual((await call('GET', path)).body.value, value);
});

test('global sleep policy is readable by a dashboard and writable only with server-wide operator access', async () => {
  const path = '/v1/settings/sleep-after';
  const put = (sleep_after, token) => call('PUT', path, { sleep_after }, token);
  const viewer = (await call('POST', '/v1/tokens', { scope: 'viewer' })).body.token;
  const operator = (await call('POST', '/v1/tokens', { scope: 'operator' })).body.token;
  assert.equal((await call('GET', path, undefined, null)).status, 401);
  assert.equal((await call('GET', path, undefined, office.token)).status, 403);
  assert.deepEqual((await call('GET', path, undefined, viewer)).body, { sleep_after: null });
  assert.equal((await put('24h', viewer)).status, 403);
  assert.equal((await put('24h', office.token)).status, 403);
  for (const body of [{}, { sleep_after: 'never' }, { sleep_after: '0s' }, { sleep_after: '-5m' }, { sleep_after: 0 },
    { sleep_after: -1 }, { sleep_after: false }, { sleep_after: '999999999999999d' }, { sleep_after: '1h', extra: 0 }]) {
    assert.equal((await call('PUT', path, body)).status, 400);
  }
  assert.deepEqual((await put('90m', operator)).body, { sleep_after: '90m' });

  const { principal, token: { token } } = (await call('POST', '/v1/principals', { type: 'person', name: 'sleep-operator' })).body;
  const a = (await call('POST', '/v1/agents', agentBody({ name: 'wake-target' }))).body.agent;
  const grant = (object_type, object) => call('POST', '/v1/grants', {
    subject_type: 'principal', subject: { principal: principal.id }, object_type, object, role: 'operator',
  });
  await grant('agent', { agent: a.id });
  await grant('node', { node: office.id });
  assert.equal((await put(null, token)).status, 403);
  const wake = `/v1/agents/${a.id}/wake`;
  assert.equal((await call('POST', wake, undefined, viewer)).status, 403);
  assert.equal((await call('POST', wake, undefined, token)).body.agent.last_wake_at, null); // already awake
  await grant('space', { space: 'work' });
  assert.equal((await put(null, token)).status, 403);
  await grant('space', { space: 'personal' });
  assert.deepEqual((await put(null, token)).body, { sleep_after: null });
  assert.deepEqual((await put(null, token)).body, { sleep_after: null });
  const events = (await call('GET', '/v1/events', undefined, viewer)).body.events.filter((e) => e.type === 'sleep_after_changed');
  assert.deepEqual(events.map((e) => e.data), [{ old: null, new: '90m' }, { old: '90m', new: null }]);
});

test('per-space sleep policy is readable by space viewers, writable by space operators, and scoped in events', async () => {
  const workPath = '/v1/spaces/work/sleep-after';
  const personalPath = '/v1/spaces/personal/sleep-after';
  const put = (path, sleep_after, token) => call('PUT', path, { sleep_after }, token);
  assert.equal((await call('GET', workPath, undefined, null)).status, 401);
  assert.equal((await call('GET', workPath, undefined, office.token)).status, 403);
  assert.equal((await call('GET', '/v1/spaces/no-such-space/sleep-after')).status, 404);
  assert.deepEqual((await call('GET', workPath)).body, { sleep_after: null });

  const { principal, token: { token } } = (await call('POST', '/v1/principals', { type: 'person', name: 'work-only' })).body;
  const grant = (role, space) => call('POST', '/v1/grants', {
    subject_type: 'principal', subject: { principal: principal.id }, object_type: 'space', object: { space }, role,
  });
  await grant('viewer', 'work');
  assert.deepEqual((await call('GET', workPath, undefined, token)).body, { sleep_after: null });
  assert.equal((await put(workPath, '4h', token)).status, 403);
  assert.equal((await call('GET', personalPath, undefined, token)).status, 404);
  assert.equal((await put(personalPath, '4h', token)).status, 404);

  await grant('operator', 'work');
  for (const body of [{}, { sleep_after: 'off' }, { sleep_after: '0s' }, { sleep_after: '-5m' }, { sleep_after: 0 },
    { sleep_after: -1 }, { sleep_after: false }, { sleep_after: '999999999999999d' }, { sleep_after: '1h', extra: 0 }]) {
    assert.equal((await call('PUT', workPath, body, token)).status, 400);
  }
  assert.deepEqual((await put(workPath, '4h', token)).body, { sleep_after: '4h' });
  const workId = (await call('GET', '/v1/spaces', undefined, token)).body.spaces.find((s) => s.slug === 'work').id;
  assert.deepEqual((await call('GET', `/v1/spaces/${workId}/sleep-after`, undefined, token)).body, { sleep_after: '4h' });
  assert.equal((await call('GET', '/v1/spaces', undefined, token)).body.spaces.find((s) => s.slug === 'work').sleep_after, '4h');
  assert.deepEqual((await put(workPath, 'never', token)).body, { sleep_after: 'never' });
  assert.deepEqual((await put(workPath, null, token)).body, { sleep_after: null });
  assert.deepEqual((await put(workPath, null, token)).body, { sleep_after: null });

  // A change on personal is hidden from a caller who cannot see personal.
  assert.deepEqual((await put(personalPath, '2h')).body, { sleep_after: '2h' });
  const workEvents = (await call('GET', '/v1/events', undefined, token)).body.events.filter((e) => e.type === 'sleep_after_changed' && e.space_id);
  assert.deepEqual(workEvents.map((e) => e.data), [
    { old: null, new: '4h' }, { old: '4h', new: 'never' }, { old: 'never', new: null },
  ]);
  await put(personalPath, null);
});

test('POST /v1/agents creates (201); GET by id and by name; PATCH bumps revision; bad input 400/422', async () => {
  const created = await call('POST', '/v1/agents', agentBody({ name: 'creator' }));
  assert.equal(created.status, 201);
  const a = created.body.agent;
  assert.equal(a.node_id, office.id);
  assert.equal(a.status, 'node_offline');
  assert.equal((await call('GET', `/v1/agents/${a.id}`)).body.agent.name, 'creator');
  assert.equal((await call('GET', '/v1/agents/creator')).body.agent.id, a.id);
  const patched = await call('PATCH', '/v1/agents/creator', { notes: 'hi' });
  assert.equal(patched.body.agent.notes, 'hi');
  assert.ok(patched.body.agent.revision > a.revision);
  assert.equal((await call('POST', '/v1/agents', agentBody({ kind: 'gemini' }))).status, 422);
  assert.equal((await call('POST', '/v1/agents', agentBody({ cwd: 'rel' }))).status, 400);
  assert.equal((await call('POST', '/v1/agents', '{not json')).status, 400);
  assert.ok((await call('GET', '/v1/agents')).body.agents.some((x) => x.id === a.id));
  assert.equal((await call('GET', '/v1/nope')).status, 404);
});

test('ambiguous name → 409 with candidates; ids still work', async () => {
  const one = (await call('POST', '/v1/agents', agentBody({ name: 'twin' }))).body.agent;
  const two = (await call('POST', '/v1/agents', agentBody({ name: 'twin', space: 'personal' }))).body.agent;
  const r = await call('GET', '/v1/agents/twin');
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'ambiguous');
  assert.deepEqual(r.body.candidates.map((c) => c.id), [one.id, two.id]);
  assert.deepEqual(r.body.candidates[0], { id: one.id, name: 'twin', space: 'work', node: 'workstation' });
  assert.equal((await call('GET', `/v1/agents/${two.id}`)).body.agent.space_slug, 'personal');
});

test('contact: 404 unknown, 403 without contact, 409 {status} without a channel, 200 with a pending buzz channel', async () => {
  const a = (await call('POST', '/v1/agents', agentBody({ name: 'reach' }))).body.agent;
  assert.equal((await call('GET', '/v1/agents/nobody/contact')).status, 404);
  const none = await call('GET', `/v1/agents/${a.id}/contact`);
  assert.equal(none.status, 409);
  assert.deepEqual(none.body, { error: 'no_channel', detail: 'agent has no channel', status: 'node_offline' });
  const { body: viewer } = await call('POST', '/v1/principals', { type: 'person', name: 'viewer' });
  await call('POST', '/v1/grants', { subject_type: 'principal', subject: { principal: viewer.principal.id }, role: 'viewer', object_type: 'agent', object: { agent: a.id } });
  assert.equal((await call('GET', `/v1/agents/${a.id}/contact`, undefined, viewer.token.token)).status, 403);
  const config = { identity: 'reach', npub: 'npub1abc', relay: 'wss://buzz.example' };
  const ch = await call('POST', `/v1/agents/${a.id}/channels`, { type: 'buzz', config });
  assert.equal(ch.status, 201);
  const ok = await call('GET', `/v1/agents/${a.id}/contact?type=buzz`);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.agent, { id: a.id, name: 'reach', space: 'work' });
  assert.deepEqual(ok.body.channels, [{ id: ch.body.channel.id, type: 'buzz', source: 'configured', label: null, config, display: null, state: 'pending',
    verified_at: null, changed_at: ch.body.channel.changed_at }]);
  assert.equal((await call('GET', `/v1/agents/${a.id}/contact?type=herdr-pane`)).status, 409);
  assert.equal((await call('DELETE', `/v1/agents/${a.id}/channels/${ch.body.channel.id}`)).status, 204);
});

test('channels: opaque config stored as-is; 400 for a bad type, a non-object or oversized config; PUT edits; 404 unknown id', async () => {
  const a = (await call('POST', '/v1/agents', agentBody({ name: 'chan' }))).body.agent;
  const path = `/v1/agents/${a.id}/channels`;
  for (const body of [{ type: 'Buzz', config: {} }, { type: 'buzz', config: [] }, { type: 'buzz', config: 'x' }, { type: 'buzz' },
    { type: 'buzz', config: { x: 'a'.repeat(16377) } }, { type: 'buzz', config: {}, address: {} }]) {
    const r = await call('POST', path, body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(r.body.error, 'bad_request');
  }
  const ch = (await call('POST', path, { type: 'matrix', config: { room: '!x:y', deep: { a: [1] } }, ord: 2 })).body.channel;
  assert.deepEqual(ch.config, { room: '!x:y', deep: { a: [1] } });
  const put = await call('PUT', `${path}/${ch.id}`, { config: { room: '!z:y' } });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.channel.config, { room: '!z:y' });
  assert.equal((await call('PUT', `${path}/no-such`, { ord: 1 })).status, 404);
  assert.equal((await call('DELETE', `${path}/${ch.id}`)).status, 204);
  assert.equal((await call('DELETE', `${path}/${ch.id}`)).status, 404);
  const types = (await call('GET', `/v1/events?agent=${a.id}`)).body.events.map((e) => e.type);
  assert.deepEqual(types, ['agent_created', 'channel_added', 'channel_changed', 'channel_removed']);
});

test('retire, tokens, grants, nodes, events round trip', async () => {
  const a = (await call('POST', '/v1/agents', agentBody({ name: 'short-lived' }))).body.agent;
  assert.equal((await call('POST', `/v1/agents/${a.id}/retire`)).body.agent.status, 'retired');
  const tok = await call('POST', '/v1/tokens', { scope: 'viewer' });
  assert.equal(tok.status, 201);
  assert.equal((await call('GET', '/v1/me', undefined, tok.body.token)).status, 200);
  assert.equal((await call('DELETE', `/v1/tokens/${tok.body.id}`)).status, 204);
  assert.equal((await call('GET', '/v1/me', undefined, tok.body.token)).status, 401);
  const grants = await call('GET', '/v1/grants?object=space:work');
  assert.equal(grants.body.grants[0].role, 'owner');
  const nodes = await call('GET', '/v1/nodes');
  assert.ok(nodes.body.nodes.some((n) => n.id === office.id && n.state === 'offline'));
  assert.equal((await call('GET', `/v1/nodes/${office.id}`)).body.node.name, 'workstation');
  const ev = await call('GET', `/v1/events?agent=${a.id}`);
  assert.deepEqual(ev.body.events.map((e) => e.type), ['agent_created', 'agent_retired']);
});

test('CORS: allowed origin echoed, preflight answered without a credential', async () => {
  const pre = await call('OPTIONS', '/v1/agents', undefined, null, { origin: 'https://front.example', 'access-control-request-method': 'POST' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://front.example');
  assert.match(pre.headers.get('access-control-allow-headers'), /\bif-match\b/i);
  const other = await call('GET', '/v1/me', undefined, boot.token, { origin: 'https://evil.example' });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('SSE /v1/stream delivers agent_created to a caller who can see it, and replays with since=', async () => {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/stream`, { headers: { authorization: `Bearer ${boot.token}` }, signal: ac.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  const reader = res.body.getReader();
  const created = (await call('POST', '/v1/agents', agentBody({ name: 'streamed' }))).body.agent;
  let text = '';
  while (!text.includes('event: agent_created')) text += Buffer.from((await reader.read()).value).toString();
  const frame = text.split('\n\n').find((f) => f.includes('event: agent_created'));
  const data = JSON.parse(/data: (.*)/.exec(frame)[1]);
  assert.equal(data.agent_id, created.id);
  assert.equal(data.data.agent.name, 'streamed');
  ac.abort();

  const replay = new AbortController();
  const again = await fetch(`${base}/v1/stream?since=${data.seq - 1}`, { headers: { authorization: `Bearer ${boot.token}` }, signal: replay.signal });
  const r2 = again.body.getReader();
  let t2 = '';
  while (!t2.includes(`id: ${data.seq}\n`)) t2 += Buffer.from((await r2.read()).value).toString();
  replay.abort();
});

test('SSE hides events the caller may not see', async () => {
  const { body: stranger } = await call('POST', '/v1/principals', { type: 'person', name: 'stranger' });
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/stream?since=0`, { headers: { authorization: `Bearer ${stranger.token.token}` }, signal: ac.signal });
  const reader = res.body.getReader();
  await call('POST', '/v1/agents', agentBody({ name: 'secret' }));
  await call('POST', '/v1/tokens', {}, stranger.token.token);   // an event the stranger caused: visible to them
  let text = '';
  while (!text.includes('event: credential_added')) text += Buffer.from((await reader.read()).value).toString();
  assert.ok(!text.includes('secret'));
  ac.abort();
});

test('a report that changes usage: an ephemeral usage frame for callers who see the agent; /v1/usage and /metrics sum it', async () => {
  const metered = (await call('POST', '/v1/agents', agentBody({ name: 'metered' }))).body.agent;
  const { body: stranger } = await call('POST', '/v1/principals', { type: 'person', name: 'outsider' });
  const open = async (token) => {
    const ac = new AbortController();
    const res = await fetch(`${base}/v1/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
    const reader = res.body.getReader();
    let text = '';
    return { ac, until: async (s) => { while (!text.includes(s)) text += Buffer.from((await reader.read()).value).toString(); return text; } };
  };
  const mine = await open(boot.token);
  const theirs = await open(stranger.token.token);
  await Promise.all([mine.until(': rostr'), theirs.until(': rostr')]);
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
  const item = (o) => ({ agent_id: metered.id, session: '/s/m.jsonl', role: 'main', name: null, model: 'sonnet', hour,
    input: 10, output: 2, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0.1, ...o });
  model.applyReport(office.id, { usage: [item()] });
  model.applyReport(office.id, { usage: [item({ input: 25, cost: null })] });
  await call('POST', '/v1/tokens', {}, stranger.token.token);   // an event the stranger may see, after the usage frames

  const text = await mine.until('"input":15');
  const frames = text.split('\n\n').filter((f) => f.startsWith('event: usage\n'));
  assert.deepEqual(frames.map((f) => JSON.parse(/^data: (.*)$/m.exec(f)[1])), [
    { node_id: office.id, agents: [{ agent_id: metered.id, space_id: metered.space_id, input: 10, output: 2, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0.1 }] },
    { node_id: office.id, agents: [{ agent_id: metered.id, space_id: metered.space_id, input: 15, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost: -0.1 }] },
  ]);
  assert.ok(!/^id: /m.test(frames.join('\n')), 'usage frames carry no id');
  assert.ok(!(await theirs.until('event: credential_added')).includes('event: usage'));
  mine.ac.abort();
  theirs.ac.abort();

  const usage = await call('GET', `/v1/usage?agent=${metered.id}&by=agent,model`);
  assert.equal(usage.status, 200);
  assert.deepEqual(usage.body.rows, [{ agent_id: metered.id, agent: 'metered', model: 'sonnet', input: 25, output: 2, cache_read: 0, cache_write: 0,
    reasoning: 0, cost: 0, cost_complete: false }]);
  assert.equal((await call('GET', '/v1/usage?by=colour')).status, 400);
  assert.deepEqual((await call('GET', '/v1/usage', undefined, stranger.token.token)).body.rows, []);
  const metrics = (await call('GET', '/metrics', undefined, null)).body;
  assert.match(metrics, /^rostr_usage_tokens_total\{space="work",agent="metered",role="main",type="input"\} 25$/m);
  assert.match(metrics, /^rostr_usage_cost_usd_total\{space="work",agent="metered",role="main"\} 0$/m);
});

test('a null or non-object JSON body and a malformed path are 400, never 500', async () => {
  for (const path of ['/v1/spaces', '/v1/nodes', '/v1/tokens', '/v1/principals', '/v1/grants', '/v1/agents/adopt']) {
    for (const body of ['null', '[]', '7']) {
      const r = await call('POST', path, body);
      assert.equal(r.status, 400, `${path} ${body}`);
      assert.equal(r.body.error, 'bad_request');
    }
  }
  const r = await call('GET', '/v1/agents/%E0');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'bad_request');
});

test('a malformed URL is a 400 and a failing /metrics a 500; the server keeps answering', async (t) => {
  assert.equal((await call('GET', '//', undefined, null)).status, 400);
  const metrics = model.metrics;
  t.after(() => { model.metrics = metrics; });
  t.mock.method(console, 'error', () => {});
  model.metrics = () => { throw new Error('integer overflow'); };
  const failed = await call('GET', '/metrics', undefined, null);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: 'internal', detail: 'internal error' });
  model.metrics = metrics;
  assert.equal((await call('GET', '/metrics', undefined, null)).status, 200);
});

test('a body over the limit is answered 400, not dropped', async () => {
  const r = await call('POST', '/v1/spaces', { slug: 'big', name: 'x'.repeat(1_100_000) });
  assert.equal(r.status, 400);
  assert.equal(r.body.detail, 'body too large');
  assert.equal((await call('GET', '/v1/me')).status, 200);
});

test('SSE follows access as it changes: a revoked grant stops its events, a revoked token ends the stream; since must be a seq', async () => {
  const { body: guest } = await call('POST', '/v1/principals', { type: 'person', name: 'guest' });
  const { body: granted } = await call('POST', '/v1/grants', { subject_type: 'principal', subject: { principal: guest.principal.id }, role: 'viewer', object_type: 'space', object: { space: 'personal' } });
  const res = await fetch(`${base}/v1/stream`, { headers: { authorization: `Bearer ${guest.token.token}` } });
  const reader = res.body.getReader();
  let text = '';
  let ended = false;
  const until = async (s) => {
    while (!text.includes(s) && !ended) {
      const { value, done } = await reader.read();
      if (done) ended = true; else text += Buffer.from(value).toString();
    }
  };
  await until(': rostr');
  await call('POST', '/v1/agents', agentBody({ name: 'while-granted', space: 'personal' }));
  await until('while-granted');
  assert.equal((await call('DELETE', `/v1/grants/${granted.grant.id}`)).status, 204);
  await call('POST', '/v1/agents', agentBody({ name: 'after-revoke', space: 'personal' }));
  assert.equal((await call('DELETE', `/v1/tokens/${guest.token.id}`)).status, 204);
  await until('never sent');
  assert.equal(ended, true);
  assert.ok(text.includes('while-granted') && !text.includes('after-revoke'));
  for (const since of ['abc', '-1', '1.5', '9007199254740992']) assert.equal((await call('GET', `/v1/stream?since=${since}`)).status, 400);
});

test('a stream that stops reading is disconnected when its queued events exceed the buffer bound', { timeout: 5000 }, async (t) => {
  const net = require('node:net');
  const { once } = require('node:events');
  const { body: { agent } } = await call('POST', '/v1/agents', agentBody({ name: 'slow-reader' }));
  const connected = once(server, 'connection');
  const client = net.connect(new URL(base).port, '127.0.0.1', () => {
    client.write(`GET /v1/stream HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${boot.token}\r\n\r\n`);
  });
  t.after(() => client.destroy());
  const [socket] = await connected;
  await once(client, 'data'); // response headers; read nothing else
  client.pause();
  const closed = once(socket, 'close');
  const notes = 'x'.repeat(16_384);
  model.tx(() => {
    for (let i = 0; i < 400; i++) model.append({ type: 'agent_changed', actor_id: boot.principal_id, agent_id: agent.id, space_id: agent.space_id, data: { notes } });
  });
  await closed;
  assert.equal(socket.destroyed, true);
  assert.equal((await call('GET', '/v1/me')).status, 200);
});

test('POST /v1/agents/:ref/rebind moves an agent onto an observed instance and supports takeover with immediate contact', async () => {
  const t3 = (await call('POST', '/v1/nodes', { name: 't3-box' })).body;
  model.nodeConnected(t3.id, {
    host: { type: 't3code', id: 'env-app', can: [], describes: 'host', durable: true, reads: ['model'] },
    channel_types: ['t3-thread'], profiles: [], accepted_spaces: ['work'],
  });
  const standing = (await call('POST', '/v1/agents', agentBody({ name: 'rebind-me', tags: ['keep'], notes: 'history' }))).body.agent;
  // Auto-registered / adopted agent holding thread-1 with an observed channel
  model.applyReport(t3.id, {
    revision: model.desiredFor(t3.id).revision,
    instances: [{ id: 'thread-1', workspace_label: 'proj', cwd: '/work/proj', kind: 'acp', name: 'Thread One', profile: 'acp-work', status: 'idle', session_id: 'thread-1', agent_id: null }],
  });
  const dup = (await call('POST', '/v1/agents/adopt', { node: t3.id, instance_id: 'thread-1', space: 'work' })).body.agent;
  model.applyReport(t3.id, {
    revision: model.desiredFor(t3.id).revision,
    instances: [{ id: 'thread-1', workspace_label: 'proj', cwd: '/work/proj', kind: 'acp', name: 'Thread One', profile: 'acp-work', status: 'working', session_id: 'thread-1', agent_id: dup.id }],
    channels: [{ agent_id: dup.id, type: 't3-thread', source: 'observed', config: { thread_id: 'thread-1' }, display: { text: 'thread-1 on t3-box' }, label: 'Thread One' }],
  });
  // Without takeover -> 409 conflict
  const conflict = await call('POST', `/v1/agents/${standing.id}/rebind`, { node: t3.id, instance_id: 'thread-1' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'conflict');
  // With takeover -> 200, keeps id/tags/notes, retires duplicate, transfers observed contact channel immediately
  const rebound = await call('POST', `/v1/agents/${standing.id}/rebind`, { node: t3.id, instance_id: 'thread-1', takeover: true });
  assert.equal(rebound.status, 200);
  assert.equal(rebound.body.agent.id, standing.id);
  assert.equal(rebound.body.agent.node_id, t3.id);
  assert.equal(rebound.body.agent.name, 'Thread One');
  assert.deepEqual(rebound.body.agent.tags, ['keep']);
  assert.equal(rebound.body.agent.notes, 'history');
  assert.equal((await call('GET', `/v1/agents/${dup.id}`)).body.agent.status, 'retired');
  const contact = await call('GET', `/v1/agents/${standing.id}/contact`);
  assert.equal(contact.status, 200);
  assert.equal(contact.body.channels[0].type, 't3-thread');
  assert.equal(contact.body.channels[0].display.text, 'thread-1 on t3-box');
  // Idempotent repeat -> 200 with unchanged revision
  const again = await call('POST', `/v1/agents/${standing.id}/rebind`, { node: t3.id, instance_id: 'thread-1' });
  assert.equal(again.status, 200);
  assert.equal(again.body.agent.revision, rebound.body.agent.revision);
});
