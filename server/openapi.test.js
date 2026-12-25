const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const Ajv2020 = require('ajv/dist/2020');
const WebSocket = require('ws');
const { openDb } = require('./db');
const { createModel } = require('./model');
const { createApp, routes } = require('./app');
const { attachNodeHub } = require('./ws');
const { resolvePrincipal } = require('./auth');
const { STATUS } = require('./model/errors');

// The contract (openapi.yaml) against the server: every route documented, every documented operation
// served, and every response body valid against the schema the spec declares for its status.

const SPEC_TEXT = fs.readFileSync(path.join(__dirname, '../openapi.yaml'), 'utf8');
const SPEC = YAML.parse(SPEC_TEXT);
const SPEC_ID = 'https://rostr.example.net/openapi.yaml';
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
// Served by app.js / ws.js outside the route table.
const EXTRA = [['GET', '/v1/stream'], ['GET', '/v1/node'], ['GET', '/health'], ['GET', '/metrics'], ['GET', '/'], ['GET', '/openapi.yaml']];
const opKey = (method, p) => `${method.toUpperCase()} ${p}`;

// Strict, except `required` in allOf/if-then branches that name properties declared beside them.
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
ajv.addVocabulary(['openapi', 'info', 'servers', 'paths', 'components', 'security', 'tags', 'webhooks', 'externalDocs', 'jsonSchemaDialect']);
// The server writes every time with Date#toISOString.
ajv.addFormat('date-time', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
ajv.addSchema({ ...SPEC, $id: SPEC_ID });

const seg = (s) => encodeURIComponent(String(s).replace(/~/g, '~0').replace(/\//g, '~1'));
// Follows an OpenAPI $ref (responses are often refs); returns the node and its pointer.
function deref(node, pointer) {
  if (!node.$ref) return { node, pointer };
  const parts = node.$ref.replace(/^#\//, '').split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  return deref(parts.reduce((o, p) => o[p], SPEC), `#/${parts.map(seg).join('/')}`);
}
function validate(pointer, value, label) {
  const v = ajv.getSchema(`${SPEC_ID}${pointer}`);
  assert.ok(v, `${label}: no schema at ${pointer}`);
  if (v(value)) return;
  const errors = v.errors.map((e) => {
    const extra = e.params.additionalProperty ?? e.params.unevaluatedProperty;
    return `${e.instancePath || '/'} ${e.message}${extra ? ` (${extra})` : ''} [${e.schemaPath}]`;
  });
  assert.fail(`${label}:\n  ${errors.join('\n  ')}\n  body: ${JSON.stringify(value).slice(0, 2000)}`);
}
const schemaOf = (name) => `#/components/schemas/${name}`;

test('every route is in openapi.yaml and every operation in it is served', () => {
  const spec = Object.entries(SPEC.paths).flatMap(([p, item]) => METHODS.filter((m) => item[m]).map((m) => opKey(m, p)));
  const served = [...routes({}).map((r) => opKey(r.method, r.path.replace(/:(\w+)/g, '{$1}'))), ...EXTRA.map(([m, p]) => opKey(m, p))];
  assert.deepEqual(spec.filter((k) => !served.includes(k)), [], 'in openapi.yaml, not served');
  assert.deepEqual(served.filter((k) => !spec.includes(k)), [], 'served, not in openapi.yaml');
  assert.equal(new Set(served).size, served.length);
});

test('every component schema compiles', () => {
  for (const name of Object.keys(SPEC.components.schemas)) assert.ok(ajv.getSchema(`${SPEC_ID}${schemaOf(name)}`), name);
});

test('event types select their payload, including retained rows and node results without detail', () => {
  const at = '2026-10-06T12:00:00.000Z';
  const envelope = { seq: 1, at, space_id: 'work', agent_id: 'agent', node_id: 'node', actor_id: 'node' };
  const valid = (type, data, ids) => ajv.validate(`${SPEC_ID}${schemaOf('Event')}`, { ...envelope, ...ids, type, data });
  const instance = { instance_id: 'w1:p1' };
  const launch = { ...instance, workspace_id: 'w1', name: 'reviewer' };
  const status = { old: 'missing', new: 'working' };
  const agent = { id: 'agent', space_id: 'work', space_slug: 'work', name: 'reviewer', kind: 'omp', profile: 'omp', cwd: '/work',
    workspace_label: null, session_id: 's1', resume: true, relaunch_on_exit: false, enabled: true, tags: [], revision: 2 };
  const snapshot = { ...agent, reports_to: null, expires_at: null, sleep_after: null, asleep_at: null, idle_since: null,
    sleep_reason: null, last_wake_at: null };
  for (const [type, data] of [
    ['adopted', { ...instance, agent: snapshot, by: 'node', reason: 'seen' }],
    ['agent_restored', { ...instance, by: 'node', agent: snapshot }],
    ['agent_rebound', { ...instance, old_node_id: 'node-old', old_instance_id: 'w0:p1', took_over: 'dup-agent', agent: snapshot }],
    ['agent_rebound', { ...instance, old_node_id: 'node-old', old_instance_id: null, agent: snapshot }],
    ['agent_changed', { changes: { enabled: { old: 1, new: 0 }, notes: { old: '', new: 'Review' } } }],
    ['agent_retired', {}],
    ['agent_retired', { cause: 'rebound', reason: 'taken_over', into: 'agent' }],
    ['agent_retired', { by: 'node', cause: 'owner', reason: 'worktree_removed', path: '/work' }],
    ['agent_retired', { ...instance, by: 'node', cause: 'program', reason: 'exited' }],
    ['status_changed', { ...instance, ...status }],
    ['status_changed', { ...instance, old: 'asleep', new: 'missing' }],
    ['session_recorded', { old: null, new: 's1' }],
    ['links_changed', { ...instance, old: {}, new: { web: 'https://example.net/work' } }],
    ['tokens_changed', { ...instance, old: [{ source: 'workspace', name: 'branch', text: 'main' }], new: [] }],
    ['launched', { ...launch, continued: true }],
    ['launched', { ...launch, name: null, resume_failed: 's1' }],
    ['resumed', { ...launch, session_changed: false }],
    ['launch_failed', { instance_id: null, error: 'launch failed', retry_at: at }],
    ['launch_refused', { reason: 'unknown_profile', profile: 'other' }],
    ['renamed', { ...instance, name: 'reviewer-2', wanted: 'reviewer', reason: 'agent_name_taken' }],
    ['relabeled', { workspace_id: 'w1', label: 'Review' }],
    ['exited', instance],
    ['expire_failed', {}],
    ['adopted', { pane_id: 'w1:p1', agent: { ...agent, launcher: 'herdr' } }],
    ['status_changed', { pane_id: 'w1:p1', ...status }],
    ['agent_retired', { by: 'node', reason: 'expired', pane_id: null, expires_at: at }],
    ['agent_retired', { by: 'node', reason: 'pane_closed', pane_id: 'w1:p1' }],
    ['launched', { pane_id: 'w1:p1', workspace_id: 'w1', herdr_name: 'reviewer' }],
    ['inference_changed', { pane_id: 'w1:p1', old: null, new: null }],
    ['conflict', { agent_id: 'agent', pane_ids: ['w1:p1', 'w1:p2'] }],
  ]) assert.equal(valid(type, data), true, `${type}: ${JSON.stringify(data)}`);

  for (const [type, data] of [
    ['adopted', { agent: snapshot }],
    ['agent_restored', { ...instance, by: 'node', agent: { ...snapshot, reports_to: { id: 'manager' } } }],
    ['agent_changed', { changes: { enabled: { old: true, new: false } } }],
    ['agent_changed', { changes: { session_id: { old: null, new: 's1' } } }],
    ['agent_retired', { by: 'node', reason: 'closed', ...instance }],
    ['agent_retired', { by: 'node', cause: 'deadline', reason: 'exited', ...instance }],
    ['agent_retired', { cause: 'rebound', reason: 'taken_over' }],
    ['agent_rebound', { ...instance, old_node_id: 'node-old', agent: snapshot }],
    ['status_changed', status],
    ['status_changed', { ...instance, ...status, pane_id: 'w1:p1' }],
    ['status_changed', { ...instance, ...status, new: 'retired' }],
    ['status_changed', { ...instance, ...status, reason: 'unexpected' }],
    ['session_recorded', { old: 's1', new: null }],
    ['links_changed', { ...instance, old: {}, new: { web: 'file:///work' } }],
    ['tokens_changed', { ...instance, old: [], new: ['main'] }],
    ['launched', { ...launch, continued: 'yes' }],
    ['launched', { ...launch, session_changed: true }],
    ['resumed', { ...launch, continued: true }],
    ['launch_failed', { ...instance, error: 'launch failed', retry_at: 30 }],
    ['launch_refused', { reason: 'unknown_profile', profile: 3 }],
    ['renamed', { ...instance, name: null }],
    ['relabeled', { ...instance, label: 'Review' }],
    ['exited', launch],
    ['expire_failed', { ...instance, retry_at: at, error: 'failed' }],
    ['credential_added', { credential_id: 'c', principal_id: 'p', provider: 'token', scope: null, token: 'secret' }],
    ['woke', { reason: 'idle 3h' }],
    ['unknown_event', {}],
  ]) assert.equal(valid(type, data), false, `${type}: ${JSON.stringify(data)}`);

  const node = { agent_id: null, space_id: null };
  const connected = { versions: { node: '1.0' }, last_revision: null };
  assert.equal(valid('node_connected', connected, node), true);
  assert.equal(valid('node_connected', { ...connected, versions: { node: 1 } }, node), false);
  assert.equal(valid('node_connected', { ...connected, last_revision: '3' }, node), false);
  for (const type of ['node_disconnected', 'node_stale', 'node_offline']) {
    assert.equal(valid(type, {}, node), true);
    assert.equal(valid(type, connected, node), false);
  }
});

test('channel events allow full and reduced data but not partial settings or other transitions', () => {
  const envelope = { seq: 1, at: '2026-10-06T12:00:00.000Z', space_id: 'work', agent_id: 'agent', node_id: 'node', actor_id: 'node' };
  const valid = (type, data) => ajv.validate(`${SPEC_ID}${schemaOf('Event')}`, { ...envelope, type, data });
  const channel = { channel_id: 'c', type: 'chat' };
  const settings = { type: 'chat', config: { room: 'reviews' }, ord: 0 };
  const address = { ...channel, label: 'Review' };
  const state = { ...address, from: 'pending', to: 'failed' };
  for (const [type, reduced, privateFields] of [
    ['channel_added', { ...channel, by: 'hand' }, { config: settings.config, ord: 0 }],
    ['channel_changed', { channel_id: 'c' }, { old: settings, new: { ...settings, ord: 3 } }],
    ['channel_removed', channel, { config: settings.config }],
    ['channel_gone', channel, { config: settings.config }],
    ['address_changed', address, { old: null, new: settings.config }],
    ['channel_failed', state, { reason: 'unreachable' }],
    ['channel_attached', { ...state, from: 'failed', to: 'attached' }, { reason: null }],
    ['channel_detached', { ...state, from: 'attached', to: 'detached', label: null }, { reason: null }],
  ]) {
    assert.equal(valid(type, reduced), true, type);
    assert.equal(valid(type, { ...reduced, ...privateFields }), true, type);
    assert.equal(valid(type, { ...reduced, display: {} }), false, type);
  }
  assert.equal(valid('address_changed', { ...address, new: settings.config }), false);
  assert.equal(valid('address_changed', { ...address, old: {}, new: null }), false);
  assert.equal(valid('channel_added', { ...channel, ord: 0 }), false);
  assert.equal(valid('channel_changed', { channel_id: 'c', old: settings, new: channel }), false);
  assert.equal(valid('channel_failed', { ...state, to: 'attached' }), false);
  assert.equal(valid('channel_failed', { ...state, label: 1 }), false);
  assert.equal(valid('channel_failed', { ...state, reason: {} }), false);
  assert.equal(valid('channel_gone', { ...channel, agent_id: 'agent', config: settings.config }), true);
});

test('schedule request and event schemas reject unknown states, executable fields and unsafe event payloads', () => {
  const valid = (schema, body) => ajv.validate(`${SPEC_ID}${schemaOf(schema)}`, body);
  const request = { space: 'work', name: 'Reviews', source: { kind: 'custom-source', key: 'job', location: { kind: 'unknown' } } };
  assert.equal(valid('ScheduleCreate', request), true);
  assert.equal(valid('ScheduleCreate', { ...request, source: { kind: 'cron', key: 'job' } }), false);
  assert.equal(valid('ScheduleCreate', { ...request, definition: { command: 'not an inventory field' } }), false);
  assert.equal(valid('SchedulePatch', { enabled: 'running' }), false);
  assert.equal(valid('SchedulePatch', { observation: { observed_at: 'yesterday' } }), false);
  assert.equal(valid('SchedulePatch', { observation: { observed_at: '2026-10-06T12:00:00+02:00', running_count: 2 } }), true);
  assert.equal(valid('SchedulePatch', { observation: { observed_at: '2026-10-06T12:00:00Z', running_count: -1 } }), false);
  assert.equal(valid('SchedulePatch', { observation: { observed_at: '2026-10-06T12:00:00Z', last_run: { outcome: 'running' } } }), false);
  const event = { seq: 1, at: '2026-10-06T12:00:00.000Z', space_id: 'work', agent_id: null, node_id: null, actor_id: 'alice',
    type: 'schedule_changed', data: { schedule_id: 'schedule', name: 'Reviews', fields: ['execution'] } };
  assert.equal(valid('Event', event), true);
  assert.equal(valid('Event', { ...event, agent_id: 'hidden' }), false);
  assert.equal(valid('Event', { ...event, node_id: 'workstation' }), false);
  assert.equal(valid('Event', { ...event, data: { ...event.data, agent_ids: ['hidden'] } }), false);
  assert.equal(valid('Event', { ...event, data: { ...event.data, metadata: { raw: true } } }), false);
  assert.equal(valid('Event', { ...event, data: { schedule_id: 'schedule', name: 'Reviews' } }), false);
  const removed = { ...event, type: 'schedule_removed', data: { schedule_id: 'schedule', name: 'Reviews' } };
  assert.equal(valid('Event', removed), true);
  assert.equal(valid('Event', { ...removed, agent_id: 'hidden' }), false);
  assert.equal(valid('Event', { ...removed, data: { ...removed.data, source: { key: 'job' } } }), false);
});

test('inference schemas retain provider-only and unknown effort, constrain provenance and event payloads', () => {
  const valid = (schema, body) => ajv.validate(`${SPEC_ID}${schemaOf(schema)}`, body);
  const observation = { model: { id: null, provider: 'custom-provider', source: 'codex-session', reported_at: null }, effort: null };
  assert.equal(valid('Inference', observation), true);
  assert.equal(valid('Inference', null), true);
  assert.equal(valid('Inference', { model: null, effort: null }), false);
  assert.equal(valid('Inference', { ...observation, filename: '/private/session' }), false);
  assert.equal(valid('Inference', { ...observation, model: { ...observation.model, source: '/private/session' } }), false);
  assert.equal(valid('Inference', { ...observation, model: { ...observation.model, id: 'x'.repeat(257) } }), false);
  assert.equal(valid('Inference', { model: { ...observation.model, provider: null }, effort: null }), false);
  for (const configured of [null, 'off', 'auto']) {
    assert.equal(valid('Inference', { model: null, effort: { configured, level: 'high', source: 'omp-thinking', reported_at: null } }), true);
  }
  const event = { seq: 1, at: '2026-10-06T12:00:00.000Z', space_id: 'work', agent_id: 'agent', node_id: 'node', actor_id: 'node',
    type: 'inference_changed', data: { old: null, new: observation, instance_id: 'w1:p1' } };
  assert.equal(valid('Event', event), true);
  assert.equal(valid('Event', { ...event, data: { ...event.data, filename: '/private/session' } }), false);
  assert.equal(valid('Event', { ...event, data: { old: null, new: observation } }), false);
});

test('expiration schemas cover explicit optional intent, cleanup results and retirement events', () => {
  const valid = (schema, body) => ajv.validate(`${SPEC_ID}${schemaOf(schema)}`, body);
  for (const expires_at of [null, '2026-11-15T12:00:00Z', '2026-11-15T14:00:00+02:00']) {
    assert.equal(valid('AgentPatch', { expires_at }), true);
    assert.equal(valid('AdoptRequest', { node: 'node', instance_id: 'w1:p1', space: 'work', name: 'agent', profile: 'omp', expires_at }), true);
  }
  for (const expires_at of [0, false, {}, 'soon', '2026-11-15', '2026-11-15T12:00:00']) {
    assert.equal(valid('AgentPatch', { expires_at }), false);
  }
  const detail = { expires_at: '2026-11-15T12:00:00.000Z', instance_id: null };
  const result = { seq: 1, agent_id: 'agent', type: 'expired', detail };
  const report = (r) => ({ type: 'report', results: [r] });
  assert.equal(valid('NodeReport', report(result)), true);
  assert.equal(valid('NodeReport', report({ ...result, detail: { ...detail, instance_id: 'w1:p1' } })), true);
  assert.equal(valid('NodeReport', report({ ...result, agent_id: null })), false);
  assert.equal(valid('NodeReport', report({ ...result, detail: {} })), false);
  assert.equal(valid('NodeReport', report({ ...result, detail: { ...detail, expires_at: null } })), false);
  assert.equal(valid('NodeReport', report({ ...result, detail: { ...detail, instance_id: '' } })), false);
  assert.equal(valid('NodeReport', report({ ...result, type: 'expire_failed', detail: { ...detail, error: 'close failed' } })), true);
  const event = { seq: 1, at: detail.expires_at, space_id: 'work', node_id: 'node', agent_id: 'agent', actor_id: 'node',
    type: 'agent_retired', data: { ...detail, by: 'node', cause: 'deadline', reason: 'expired' } };
  assert.equal(valid('Event', event), true);
  assert.equal(valid('Event', { ...event, data: { ...event.data, expires_at: null } }), false);
  assert.equal(valid('Event', { ...event, data: { ...event.data, by: 'person' } }), false);
  assert.equal(valid('Event', { ...event, data: { by: 'node', reason: 'expired' } }), false);
  assert.equal(valid('Event', { ...event, data: { ...event.data, cause: 'owner' } }), false);
  const retire = (change) => ({ type: 'report', agent_changes: [{ op: 'retire', agent_id: 'agent', ...change }] });
  assert.equal(valid('NodeReport', retire({ cause: 'owner', reason: 'closed', instance_id: 'w1:p1' })), true);
  assert.equal(valid('NodeReport', retire({ cause: 'owner', reason: 'worktree_removed', path: '/w/a' })), true);
  assert.equal(valid('NodeReport', retire({ cause: 'program', reason: 'exited', instance_id: 'w1:p1' })), true);
  assert.equal(valid('NodeReport', retire({ cause: 'owner', reason: 'expired' })), false);
  assert.equal(valid('NodeReport', retire({ cause: 'deadline', reason: 'closed' })), false);
  assert.equal(valid('NodeReport', retire({ reason: 'closed', instance_id: 'w1:p1' })), false);
  assert.equal(valid('NodeReport', retire({ cause: 'owner', reason: 'Closed' })), false);
  assert.equal(valid('NodeReport', retire({ cause: 'owner', reason: 'worktree_removed', path: 'w/a' })), false);
});

test('sleep schemas distinguish a global policy, agent overrides, and node wake intents', () => {
  const valid = (schema, value) => ajv.validate(`${SPEC_ID}${schemaOf(schema)}`, value);
  assert.equal(valid('SleepPolicy', { sleep_after: '90m' }), true);
  assert.equal(valid('SleepPolicy', { sleep_after: 'never' }), false);
  assert.equal(valid('AgentPatch', { sleep_after: 'never' }), true);
  for (const sleep_after of ['off', '1.5h', '1w', '01h', '1h\n']) {
    assert.equal(valid('AgentPatch', { sleep_after }), false);
  }
  const wake = (reason) => ({ type: 'report', wake_requests: [
    { agent_id: 'agent', asleep_at: '2026-11-30T00:00:00.000Z', reason },
  ] });
  assert.equal(valid('NodeReport', wake('input')), true);
  assert.equal(valid('NodeReport', wake('operator')), false);
  const observation = (fields) => ({ type: 'report', instances: [{ id: 'w1:p1', ...fields }] });
  assert.equal(valid('NodeReport', observation({})), true);
  assert.equal(valid('NodeReport', observation({ session_mtime: '2026-11-30T00:00:00.000Z' })), true);
  assert.equal(valid('NodeReport', observation({ session_mtime: '2026-11-30' })), false);
});

// ---- conformance: a real server, a real node WebSocket, every operation at least once

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error('condition not met');
    await sleep(10);
  }
}

test('responses conform to openapi.yaml', async (t) => {
  const db = openDb(':memory:');
  let clockOffset = 0;
  const model = createModel(db, { clock: () => Date.now() + clockOffset });
  const boot = model.init({ owner: 'alice', spaces: [{ slug: 'personal', name: 'Personal' }, { slug: 'work', name: 'Work' }] });
  const server = createApp({ db, model });
  const hub = attachNodeHub(server, { model, auth: (req) => resolvePrincipal(req, db) });
  const tailnet = createApp({ db, model, opts: { tailscale: true } });            // the ROSTR_TAILSCALE_PORT listener
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((r) => tailnet.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tailnetBase = `http://127.0.0.1:${tailnet.address().port}`;
  const sockets = [];
  t.after(() => {
    sockets.forEach((ws) => ws.terminate()); hub.close();
    for (const s of [server, tailnet]) { s.closeAllConnections(); s.close(); }
  });

  const succeeded = new Set();
  const errors = new Set();
  function conform(method, specPath, status, contentType, body, reqBody) {
    const label = `${method} ${specPath} → ${status}`;
    const m = method.toLowerCase();
    const op = SPEC.paths[specPath]?.[m];
    assert.ok(op, `${method} ${specPath} is not in openapi.yaml`);
    assert.ok(op.responses[status], `${label}: status not declared`);
    const { node: resp, pointer } = deref(op.responses[status], `#/paths/${seg(specPath)}/${m}/responses/${status}`);
    if (!resp.content) {
      assert.equal(body, '', `${label}: declared without a body`);
    } else {
      const type = Object.keys(resp.content).find((ct) => ct === (contentType || '').split(';')[0].trim());
      assert.ok(type, `${label}: content-type ${contentType} not declared`);
      validate(`${pointer}/content/${seg(type)}/schema`, body, label);
    }
    if (body && typeof body === 'object' && body.error) {
      assert.equal(STATUS[body.error] ?? 500, status, `${label}: ${body.error} has another status`);
      errors.add(`${status} ${body.error}`);
    }
    if (status < 300) {
      succeeded.add(opKey(method, specPath));
      if (reqBody !== undefined && op.requestBody) validate(`#/paths/${seg(specPath)}/${m}/requestBody/content/application~1json/schema`, reqBody, `${label} request`);
    }
  }

  async function call(method, specPath, { params = {}, query = '', body, token = boot.token, headers = {}, on = base } = {}) {
    const url = specPath.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(params[k])) + query;
    const res = await fetch(on + url, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    const text = await res.text();
    const contentType = res.headers.get('content-type');
    const parsed = (contentType || '').includes('application/json') ? JSON.parse(text) : text;
    conform(method, specPath, res.status, contentType, parsed, body);
    return { status: res.status, body: parsed };
  }
  const expect = async (status, ...args) => {
    const r = await call(...args);
    assert.equal(r.status, status, `${args[0]} ${args[1]}${args[2]?.query || ''}: ${JSON.stringify(r.body)}`);
    return r.body;
  };

  // A node over the real WebSocket; every frame either way is checked against its component schema.
  const frameErrors = [];
  function connect(token) {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/node`, { headers: { authorization: `Bearer ${token}` } });
    sockets.push(ws);
    const frames = [];
    const waiters = [];
    const SCHEMA = { desired: 'NodeDesired', error: 'NodeError', report_ack: 'NodeReportAck' };
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString());
      try { validate(schemaOf(SCHEMA[f.type] ?? 'unknown frame'), f, `/v1/node ${f.type} frame`); } catch (e) { frameErrors.push(e.message); }
      const i = waiters.findIndex((w) => w.type === f.type);
      if (i >= 0) waiters.splice(i, 1)[0].resolve(f); else frames.push(f);
    });
    const next = (type) => {
      const i = frames.findIndex((f) => f.type === type);
      if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0]);
      return new Promise((resolve) => waiters.push({ type, resolve }));
    };
    const send = (name, f) => { validate(schemaOf(name), f, `/v1/node ${f.type} frame`); ws.send(JSON.stringify(f)); };
    const opened = new Promise((resolve, reject) => {
      ws.once('upgrade', (res) => conform('GET', '/v1/node', res.statusCode, null, ''));
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return { ws, next, send, opened, frames };
  }

  // -- no credential
  const health = await expect(200, 'GET', '/health', { token: null });
  assert.equal(health.status, 'ok');
  assert.match(await expect(200, 'GET', '/metrics', { token: null }), /^# TYPE rostr_agent_up gauge$/m);
  assert.match(await expect(200, 'GET', '/', { token: null }), /<html/i);
  assert.equal(await expect(200, 'GET', '/openapi.yaml', { token: null }), SPEC_TEXT);
  await expect(401, 'GET', '/v1/me', { token: null });
  await expect(401, 'GET', '/v1/agents', { token: 'rostr_nope' });

  // -- access
  const office = await expect(201, 'POST', '/v1/nodes', { body: { name: 'workstation', ssh_target: 'alice@workstation' } });
  const laptop = await expect(201, 'POST', '/v1/nodes', { body: { name: 'laptop' } });
  await expect(403, 'GET', '/v1/me', { token: office.token });
  await expect(200, 'GET', '/v1/me');
  await expect(201, 'POST', '/v1/spaces', { body: { slug: 'lab', name: 'Lab', join_rules: { tailscale: { domain: 'example.net' } } } });
  await expect(400, 'POST', '/v1/spaces', { body: { slug: 'Lab', name: 'Lab' } });
  await expect(409, 'POST', '/v1/spaces', { body: { slug: 'lab', name: 'Lab' } });
  assert.deepEqual((await expect(200, 'GET', '/v1/spaces')).spaces.map((s) => s.slug), ['lab', 'personal', 'work']);
  const bob = await expect(201, 'POST', '/v1/principals', { body: { type: 'person', name: 'bob', tailscale_login: 'bob@example.net' } });
  await expect(201, 'POST', '/v1/principals', { body: { type: 'service', name: 'ci', scope: 'viewer' } });
  await expect(409, 'POST', '/v1/principals', { body: { type: 'person', name: 'bob2', tailscale_login: 'bob@example.net' } });
  await expect(400, 'POST', '/v1/principals', { body: { type: 'robot', name: 'r2' } });

  // -- Tailscale logins: only the server owner links them; the header counts only on the Tailscale listener
  const carol = await expect(201, 'POST', '/v1/principals', { body: { type: 'person', name: 'carol' } });
  await expect(201, 'POST', '/v1/spaces', { body: { slug: 'garden', name: 'Garden' } });
  await expect(201, 'POST', '/v1/grants', { body: { subject_type: 'principal', subject: { principal: carol.principal.id }, role: 'owner',
    object_type: 'space', object: { space: 'garden' } } });
  const asCarol = { token: carol.token.token };
  await expect(201, 'POST', '/v1/principals', { body: { type: 'person', name: 'dave' }, ...asCarol });          // a space owner adds people
  await expect(403, 'POST', '/v1/principals', { body: { type: 'person', name: 'erin', tailscale_login: 'erin@example.net' }, ...asCarol });
  const tsPath = '/v1/principals/{id}/tailscale';
  const carolTs = { params: { id: carol.principal.id } };
  await expect(403, 'PUT', tsPath, { ...carolTs, body: { login: 'carol@example.net' }, ...asCarol });            // not even for herself
  await expect(404, 'PUT', tsPath, { params: { id: 'nope' }, body: { login: 'carol@example.net' } });
  await expect(409, 'PUT', tsPath, { ...carolTs, body: { login: 'bob@example.net' } });
  const ci = (await expect(201, 'POST', '/v1/principals', { body: { type: 'service', name: 'ci2' } })).principal;
  await expect(422, 'PUT', tsPath, { params: { id: ci.id }, body: { login: 'ci@example.net' } });
  assert.equal((await expect(200, 'PUT', tsPath, { ...carolTs, body: { login: 'carol@example.net' } })).tailscale.login, 'carol@example.net');
  const asCarolTs = { token: null, headers: { 'tailscale-user-login': 'carol@example.net' } };
  const carolMe = await expect(200, 'GET', '/v1/me', { ...asCarolTs, on: tailnetBase });
  assert.deepEqual([carolMe.principal.id, carolMe.tailscale_login], [carol.principal.id, 'carol@example.net']);
  const prefsPath = '/v1/me/preferences/{app}';
  const prefs = { params: { app: 'dashboard' }, ...asCarol };
  await expect(404, 'GET', prefsPath, prefs);
  await expect(400, 'PUT', prefsPath, { ...prefs, body: { value: null } });
  const savedPrefs = await expect(200, 'PUT', prefsPath, { ...prefs, body: { value: { badges: ['working'] } } });
  assert.deepEqual(await expect(200, 'GET', prefsPath, { ...prefs, ...asCarolTs, on: tailnetBase }), savedPrefs);
  const updatePrefs = { ...prefs, headers: { 'if-match': `"${savedPrefs.revision}"` }, body: { value: {} } };
  const newPrefs = await expect(200, 'PUT', prefsPath, updatePrefs);
  const conflictPrefs = await expect(409, 'PUT', prefsPath, updatePrefs);
  assert.equal(conflictPrefs.revision, newPrefs.revision);
  assert.deepEqual(conflictPrefs.value, newPrefs.value);
  await expect(401, 'GET', '/v1/me', asCarolTs);                                                           // the main port ignores it
  assert.equal((await expect(200, 'GET', '/v1/me', { on: tailnetBase })).principal.id, boot.principal_id); // a token still wins there
  const formPost = await fetch(`${tailnetBase}/v1/tokens`, { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain', ...asCarolTs.headers } });
  assert.equal(formPost.status, 400, 'a Tailscale caller posts JSON only');
  await expect(201, 'POST', '/v1/tokens', { body: {}, ...asCarolTs, on: tailnetBase });
  await expect(403, 'DELETE', tsPath, { ...carolTs, ...asCarol });
  await expect(204, 'DELETE', tsPath, carolTs);
  await expect(404, 'DELETE', tsPath, carolTs);
  await expect(401, 'GET', '/v1/me', { ...asCarolTs, on: tailnetBase });

  // -- agents
  const agentBody = (o = {}) => ({ space: 'work', name: 'reviewer', kind: 'claude', node: office.id, profile: 'claude', cwd: '/home/alice/src/app', ...o });
  const artifacts = [{ url: 'https://example.net/artifacts/report/', metadata: { title: 'Report', custom: { tags: ['review'], score: 0.9 } } }];
  const reviewer = (await expect(201, 'POST', '/v1/agents', { body: agentBody({ tags: ['review'], workspace_label: 'app', artifacts,
    expires_at: '2099-11-15T14:00:00+02:00' }) })).agent;
  assert.equal(reviewer.expires_at, '2099-11-15T12:00:00.000Z');
  assert.deepEqual(reviewer.artifacts, artifacts);
  const twin = (await expect(201, 'POST', '/v1/agents', { body: agentBody({ name: 'twin', kind: 'omp', profile: 'omp', cwd: '/home/alice/src/twin' }) })).agent;
  assert.deepEqual(twin.artifacts, []);
  assert.equal(twin.expires_at, null);
  const twin2 = (await expect(201, 'POST', '/v1/agents', { body: agentBody({ name: 'twin', space: 'personal', kind: 'omp', profile: 'omp' }) })).agent;
  const ambiguous = await expect(409, 'GET', '/v1/agents/{ref}', { params: { ref: 'twin' } });
  assert.equal(ambiguous.error, 'ambiguous');
  await expect(404, 'GET', '/v1/agents/{ref}', { params: { ref: 'nobody' } });
  await expect(422, 'POST', '/v1/agents', { body: agentBody({ name: 'x', kind: 'gemini' }) });
  await expect(400, 'POST', '/v1/agents', { body: agentBody({ name: 'x', cwd: 'relative' }) });
  await expect(400, 'POST', '/v1/agents', { body: agentBody({ name: 'invalid-expiration', expires_at: '2026-02-30T12:00:00Z' }) });

  // -- the node: hello, desired, report (instances, an untracked pane, a conflict, an observed channel), ack
  const unauthorized = await new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/node`, { headers: { authorization: `Bearer ${boot.token}` } });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  conform('GET', '/v1/node', unauthorized, null, '');
  assert.equal(unauthorized, 401);
  const viewerNodeToken = (await expect(201, 'POST', '/v1/tokens', { body: { principal: office.id, scope: 'viewer' } })).token;
  const forbiddenNode = await new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/node`, { headers: { authorization: `Bearer ${viewerNodeToken}` } });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  conform('GET', '/v1/node', forbiddenNode, null, '');
  assert.equal(forbiddenNode, 403);
  const node = connect(office.token);
  await node.opened;
  node.send('NodeHello', { type: 'hello', protocol: 2, host: { type: 'herdr', id: 'default', can: ['launch', 'close'], describes: 'rostr', durable: false, reads: ['usage', 'model', 'effort'] }, versions: { node: '0.2.0', herdr: '0.8.2' }, channel_types: ['herdr-pane', 'buzz'], profiles: ['claude', 'omp'],
    accepted_spaces: ['work', 'personal'], may_sleep: true, ssh_target: 'alice@workstation', last_revision: 0 });
  assert.equal((await node.next('desired')).agents.length, 3);
  const uid = (id) => `t-${id}`;
  const paneConfig = { herdr_session: 'default', socket_path: '/run/herdr.sock', pane_id: 'w1:p1', herdr_name: 'reviewer' };
  const web = 'https://workstation.example.net:7317/?pane=w1%3Ap1';
  // 120 supplementary-plane glyphs: 240 UTF-16 units, 120 code points, within the schema's maxLength
  // and the most an agent carries: 16 per source, herdr-pane before herdr-workspace
  const fill = (source, n) => Array.from({ length: n }, (_, i) => ({ source, name: `t${String(i).padStart(2, '0')}`, text: source }));
  const tokens = [...fill('herdr-pane', 16), { source: 'herdr-workspace', name: 'glyphs', text: '\u{F04C2}'.repeat(120) }, { source: 'herdr-workspace', name: 'mr_opened', text: '\u{F04C2} 3' }, ...fill('herdr-workspace', 14)];
  const inference = { model: { id: 'claude-sonnet-5-5', provider: null, source: 'claude-response', reported_at: '2026-10-06T12:00:00.000Z' },
    effort: { configured: null, level: 'medium', source: 'claude-response', reported_at: '2026-10-06T12:00:00.000Z' } };
  const report = (o = {}) => ({
    type: 'report',
    instances: [
      { id: 'w1:p1', uid: uid('w1:p1'), workspace_label: 'app', cwd: '/home/alice/src/app', kind: 'claude', name: 'reviewer',
        status: 'working', session_id: 'S1', agent_id: reviewer.id, links: { web }, tokens, inference },
      { id: 'w1:p2', uid: uid('w1:p2'), workspace_label: null, cwd: '/home/alice/src/other', kind: 'omp', name: 'other',
        status: 'idle', session_id: 'S2', agent_id: null },
    ],
    conflicts: [{ agent_id: twin.id, instance_ids: ['w2:p1', 'w2:p2'] }],
    channels: [{ agent_id: reviewer.id, type: 'herdr-pane', source: 'observed', config: paneConfig,
      display: { text: 'pane w1:p1 on workstation', commands: { prompt: ['herdr', 'agent', 'prompt', 'reviewer', '<text>'], remote_prefix: ['ssh', 'alice@workstation'] } } }],
    sessions: [{ agent_id: reviewer.id, session_id: 'S1' }],
    channel_changes: [],
    results: [{ seq: 1, agent_id: reviewer.id, type: 'launched', detail: { instance_id: 'w1:p1' } },
      { seq: 2, agent_id: twin.id, type: 'launch_refused', detail: { reason: 'already in two panes' } }],
    ...o,
  });
  node.send('NodeReport', report());
  const desired = await node.next('desired');                         // the recorded session is pushed back
  assert.deepEqual(desired.bindings, { [reviewer.id]: { instance_id: 'w1:p1', uid: 't-w1:p1' } });
  node.send('NodeAck', { type: 'ack', revision: desired.revision });

  // -- reads with a populated registry
  const listed = await expect(200, 'GET', '/v1/agents', { query: '?node=workstation&status=working' });
  assert.deepEqual(listed.agents.map((a) => a.id), [reviewer.id]);
  await expect(200, 'GET', '/v1/agents', { query: `?space=work&tag=review&name=reviewer&node=${office.id}` });
  const detail = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: 'reviewer' } })).agent;
  assert.equal(detail.channels[0].node.name, 'workstation');
  assert.deepEqual([detail.links, listed.agents[0].links], [{ web }, { web }]);
  assert.deepEqual([detail.tokens, listed.agents[0].tokens], [tokens, tokens]);
  assert.deepEqual([detail.inference, listed.agents[0].inference], [inference, inference]);
  assert.deepEqual([detail.current_session, listed.agents[0].current_session], ['S1', 'S1']);
  assert.equal(detail.status_since, listed.agents[0].status_since);
  assert.equal(ajv.validate(`${SPEC_ID}${schemaOf('AgentView')}`, { ...detail, status_since: 'yesterday' }), false);
  const twinView = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: twin.id } })).agent;
  assert.deepEqual([twinView.links, twinView.tokens], [{}, []]); // no bound pane
  assert.equal(twinView.inference, null);
  // working: active now; never worked: null (both validated as AgentView above)
  assert.ok(Date.parse(detail.last_active_at) > Date.now() - 60_000);
  assert.equal(twinView.last_active_at, null);
  assert.equal(ajv.validate(`${SPEC_ID}${schemaOf('AgentView')}`, { ...detail, last_active_at: 'yesterday' }), false);
  const beforeInference = db.prepare('SELECT MAX(seq) seq FROM events').get().seq;
  const providerOnly = { model: { id: null, provider: 'alternative', source: 'codex-session', reported_at: null }, effort: null };
  const changedReport = report();
  changedReport.instances[0].inference = providerOnly;
  node.send('NodeReport', changedReport);
  await waitFor(() => db.prepare("SELECT COUNT(*) n FROM events WHERE seq > ? AND type = 'inference_changed'").get(beforeInference).n === 1);
  const changedView = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: reviewer.id } })).agent;
  assert.deepEqual(changedView.inference, providerOnly);
  const inferenceEvents = (await expect(200, 'GET', '/v1/events', { query: `?agent=reviewer&since=${beforeInference}` })).events;
  assert.deepEqual(inferenceEvents.filter((e) => e.type === 'inference_changed').map((e) => e.data),
    [{ old: inference, new: providerOnly, instance_id: 'w1:p1' }]);
  for (const event of inferenceEvents) validate(schemaOf('Event'), event, 'inference change over node WebSocket');
  node.send('NodeReport', report());
  await waitFor(() => db.prepare("SELECT COUNT(*) n FROM events WHERE seq > ? AND type = 'inference_changed'").get(beforeInference).n === 2);
  const malformedReport = report();
  malformedReport.instances[0].inference = { model: { id: 'raw-id', source: '/private/session.jsonl' },
    effort: { configured: {}, level: '\nprivate-message', source: 'claude-response' }, filename: '/private/session.jsonl' };
  node.ws.send(JSON.stringify(malformedReport)); // intentionally outside the canonical NodeReport schema
  await waitFor(() => db.prepare("SELECT COUNT(*) n FROM events WHERE seq > ? AND type = 'inference_changed'").get(beforeInference).n === 3);
  const unknownView = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: reviewer.id } })).agent;
  assert.equal(unknownView.inference, null);
  assert.equal(unknownView.status, 'working');
  const safeEvents = (await expect(200, 'GET', '/v1/events', { query: `?agent=reviewer&since=${beforeInference}` })).events;
  assert.equal(JSON.stringify(safeEvents).includes('private'), false);
  for (const event of safeEvents) validate(schemaOf('Event'), event, 'normalized malformed inference event');
  node.send('NodeReport', report());
  await waitFor(() => db.prepare("SELECT COUNT(*) n FROM events WHERE seq > ? AND type = 'inference_changed'").get(beforeInference).n === 4);
  const nodes = (await expect(200, 'GET', '/v1/nodes')).nodes;
  assert.deepEqual(nodes.map((n) => [n.name, n.may_sleep]), [['laptop', false], ['workstation', true]]);
  const officeNode = (await expect(200, 'GET', '/v1/nodes/{id}', { params: { id: office.id } })).node;
  assert.deepEqual(officeNode.untracked.map((u) => u.instance_id), ['w1:p2']);
  assert.deepEqual([officeNode.host, officeNode.channel_types], [{ type: 'herdr', id: 'default', can: ['launch', 'close'], describes: 'rostr', durable: false, reads: ['usage', 'model', 'effort'] }, ['herdr-pane', 'buzz']]);
  assert.deepEqual(nodes.map((n) => [n.name, n.host?.type ?? null]), [['laptop', null], ['workstation', 'herdr']]);
  assert.equal(officeNode.conflicts.length, 1);
  await expect(404, 'GET', '/v1/nodes/{id}', { params: { id: 'nope' } });

  // -- usage limits: an account with figures and one signed out, as the node sends them
  const limits = [
    { id: 'a1', provider: 'anthropic', label: 'j…@example.com', plan: 'pro', state: 'ok', observed_at: '2026-10-06T12:00:00.000Z', resets_available: 1,
      windows: [{ id: 'a:5h', label: '5 Hour', tier: 'large', used_percent: 104.5, duration_ms: 18000000, resets_at: '2026-10-06T15:00:00.000Z' },
        { id: 'a:cap', label: 'Cap', tier: null, used_percent: 0, duration_ms: null, resets_at: null }] },
    { id: 'a2', provider: 'openai-codex', label: null, plan: null, state: 'signed_out', observed_at: '2026-10-06T12:00:00.000Z', resets_available: null, windows: [] },
  ];
  node.send('NodeReport', report({ limits }));
  await waitFor(() => model.nodeRow(office.id).limits !== null);
  assert.deepEqual((await expect(200, 'GET', '/v1/limits')).accounts, limits.map((a) => ({ ...a, nodes: [{ id: office.id, name: 'workstation' }] })));
  await expect(401, 'GET', '/v1/limits', { token: null });
  await expect(403, 'GET', '/v1/limits', { token: office.token });

  // -- schedule inventory: every new operation and its safe event shape, without node desired changes
  const scheduleInput = { space: 'work', name: 'Reviews', source: { kind: 'cron', key: 'reviews',
    location: { kind: 'external', label: 'Native service', ref: 'example.net' }, locator: { line: 1 } },
    execution: { placement: { kind: 'pool', label: 'Workers' }, agent_ids: [reviewer.id, twin.id] },
    observation: { observed_at: new Date().toISOString(), running_count: 2,
      last_run: { outcome: 'failed', exit_code: 1, location: { kind: 'node', node_id: office.id } } },
    metadata: { nested: [{ safe: true }] } };
  const schedule = (await expect(201, 'POST', '/v1/schedules', { body: scheduleInput })).schedule;
  assert.equal(schedule.freshness, 'unknown');
  assert.equal((await expect(200, 'GET', '/v1/schedules/{id}', { params: { id: schedule.id } })).schedule.id, schedule.id);
  assert.deepEqual((await expect(200, 'GET', '/v1/schedules', {
    query: `?space=work&source=cron&location=example.net&agent=${reviewer.id}&freshness=unknown`,
  })).schedules.map((s) => s.id), [schedule.id]);
  const scheduleUpdated = (await expect(200, 'PATCH', '/v1/schedules/{id}', { params: { id: schedule.id },
    body: { definition: { summary: 'Reviews hourly', native: '0 * * * *', timezone: 'UTC' }, enabled: false,
      observation: { observed_at: new Date().toISOString(), fresh_until: new Date(Date.now() + 60000).toISOString(),
        running_count: 1, next_run_at: new Date(Date.now() + 30000).toISOString(),
        last_run: { started_at: new Date(Date.now() - 10000).toISOString(), finished_at: new Date().toISOString(), outcome: 'succeeded', exit_code: 0 } } },
  })).schedule;
  assert.equal(scheduleUpdated.enabled, false);
  assert.equal(scheduleUpdated.observation.running_count, 1);
  await expect(409, 'POST', '/v1/schedules', { body: scheduleInput });
  await expect(404, 'GET', '/v1/schedules/{id}', { params: { id: 'missing' } });
  await expect(400, 'GET', '/v1/schedules', { query: '?freshness=invalid' });
  await expect(404, 'GET', '/v1/schedules', { query: '?agent=missing' });
  await expect(400, 'PATCH', '/v1/schedules/{id}', { params: { id: schedule.id }, body: { enabled: 'running' } });
  await expect(200, 'PATCH', '/v1/schedules/{id}', { params: { id: schedule.id }, body: { observation: null } });
  await expect(204, 'DELETE', '/v1/schedules/{id}', { params: { id: schedule.id } });
  await expect(404, 'DELETE', '/v1/schedules/{id}', { params: { id: schedule.id } });
  await expect(201, 'POST', '/v1/schedules', { body: scheduleInput });           // the native job can be registered again

  // -- channels and contact
  const contactNone = await expect(409, 'GET', '/v1/agents/{ref}/contact', { params: { ref: twin.id } });
  assert.equal(contactNone.error, 'no_channel');
  const buzz = (await expect(201, 'POST', '/v1/agents/{ref}/channels', { params: { ref: reviewer.id },
    body: { type: 'buzz', config: { identity: 'reviewer', relay: 'wss://buzz.example.net' } } })).channel;
  await expect(400, 'POST', '/v1/agents/{ref}/channels', { params: { ref: reviewer.id }, body: { type: 'Buzz', config: {} } });
  await expect(200, 'PUT', '/v1/agents/{ref}/channels/{id}', { params: { ref: reviewer.id, id: buzz.id }, body: { ord: 1 } });
  await expect(404, 'PUT', '/v1/agents/{ref}/channels/{id}', { params: { ref: reviewer.id, id: 'nope' }, body: { ord: 1 } });
  const buzzState = async (state) => (await call('GET', '/v1/agents/{ref}/contact', { params: { ref: reviewer.id }, query: '?type=buzz' })).body.channels?.[0]?.state === state;
  node.send('NodeReport', report({ sessions: [], results: [],
    channels: [...report().channels, { channel_id: buzz.id, source: 'configured', state: 'failed', detail: { reason: 'relay unreachable' } }] }));
  await waitFor(() => buzzState('failed'));
  const degraded = await expect(200, 'GET', '/health', { token: null });
  assert.deepEqual(degraded.issues.map((i) => i.reason).sort(), ['channel_not_attached', 'conflict', 'launch_refused']);
  node.send('NodeReport', report({ sessions: [], results: [],
    channels: [...report().channels, { channel_id: buzz.id, source: 'configured', state: 'attached', detail: { display: { text: 'Buzz #reviewer' } } }] }));
  await waitFor(() => buzzState('attached'));
  const contact = await expect(200, 'GET', '/v1/agents/{ref}/contact', { params: { ref: 'reviewer' } });
  assert.deepEqual(contact.channels.map((c) => c.type), ['buzz', 'herdr-pane']);   // by ord: configured 1, observed 100
  await expect(200, 'GET', '/metrics', { token: null });

  // -- adopt the untracked pane
  const adopted = (await expect(201, 'POST', '/v1/agents/adopt', { body: { node: office.id, instance_id: 'w1:p2', space: 'work',
    name: 'other', profile: 'omp', expires_at: '2099-11-16T00:00:00Z' } })).agent;
  assert.equal(adopted.expires_at, '2099-11-16T00:00:00.000Z');
  assert.equal(adopted.session_id, 'S2');
  await expect(409, 'POST', '/v1/agents/adopt', { body: { node: office.id, instance_id: 'w1:p2', space: 'work', name: 'other', profile: 'omp' } });
  await expect(404, 'POST', '/v1/agents/adopt', { body: { node: office.id, instance_id: 'w9:p9', space: 'work', name: 'ghost', profile: 'omp' } });

  // -- edits
  await expect(200, 'PATCH', '/v1/agents/{ref}', { params: { ref: 'reviewer' }, body: { notes: 'reviews pull requests', tags: ['review', 'ci'] } });
  assert.equal((await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: reviewer.id } })).agent.expires_at, reviewer.expires_at);
  assert.equal((await expect(200, 'PATCH', '/v1/agents/{ref}', { params: { ref: reviewer.id }, body: { expires_at: null } })).agent.expires_at, null);
  await expect(400, 'PATCH', '/v1/agents/{ref}', { params: { ref: reviewer.id }, body: { expires_at: 'soon' } });
  assert.deepEqual((await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: reviewer.id } })).agent.artifacts, artifacts);
  await expect(400, 'PATCH', '/v1/agents/{ref}', { params: { ref: reviewer.id }, body: { artifacts: [{ url: 'javascript:alert(1)' }] } });
  await expect(200, 'PUT', '/v1/agents/{ref}', { params: { ref: twin2.id }, body: agentBody({ name: 'twin', space: 'personal', kind: 'omp', profile: 'omp', enabled: false }) });
  await expect(400, 'PATCH', '/v1/agents/{ref}', { params: { ref: 'reviewer' }, body: { colour: 'red' } });
  await expect(200, 'POST', '/v1/agents/{ref}/retire', { params: { ref: twin2.id } });
  await expect(409, 'POST', '/v1/agents/{ref}/retire', { params: { ref: twin2.id } });
  await expect(409, 'POST', '/v1/agents', { body: agentBody({ name: 'late', reports_to: twin2.id }) });   // reporting to a retired agent
  await expect(400, 'PATCH', '/v1/agents/{ref}', { params: { ref: 'reviewer' }, body: { notes: 'n'.repeat(16385) } });
  await expect(400, 'POST', '/v1/agents', { body: agentBody({ name: 'late', node: [office.id] }) });
  await expect(200, 'GET', '/v1/agents', { query: '?status=retired' });

  // -- reports to: an agent, a loop refused, a person; a viewer who cannot see the target gets it hidden
  assert.equal((await expect(200, 'PATCH', '/v1/agents/{ref}', { params: { ref: 'reviewer' }, body: { reports_to: twin.id } })).agent.reports_to.name, 'twin');
  assert.match((await expect(409, 'PATCH', '/v1/agents/{ref}', { params: { ref: twin.id }, body: { reports_to: 'reviewer' } })).detail, /loop/);
  assert.equal((await expect(200, 'PATCH', '/v1/agents/{ref}', { params: { ref: twin.id }, body: { reports_to: boot.principal_id } })).agent.reports_to.type, 'person');

  // -- grants and a second person
  const viewerGrant = (await expect(201, 'POST', '/v1/grants', { body: { subject_type: 'principal', subject: { principal: bob.principal.id }, role: 'viewer',
    object_type: 'agent', object: { agent: reviewer.id } } })).grant;
  const asViewer = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: reviewer.id }, token: bob.token.token })).agent;
  assert.ok(asViewer.channels.every((c) => !('config' in c)), 'a viewer sees channel summaries');
  assert.deepEqual(asViewer.reports_to, { hidden: true });
  assert.deepEqual(asViewer.links, { web }, 'links are shown to viewers');
  assert.deepEqual(asViewer.artifacts, artifacts);
  assert.deepEqual(asViewer.inference, inference, 'safe inference is shown to viewers');
  await expect(403, 'GET', '/v1/agents/{ref}/contact', { params: { ref: reviewer.id }, token: bob.token.token });
  // the log as a viewer reads it: channel events without settings or addresses, grants only when they name him
  const viewed = (await expect(200, 'GET', '/v1/events', { query: '?limit=1000', token: bob.token.token })).events;
  const channelEvents = viewed.filter((e) => e.type.startsWith('channel_') || e.type === 'address_changed');
  assert.ok(channelEvents.some((e) => e.type === 'channel_added') && channelEvents.some((e) => e.type === 'address_changed'));
  assert.ok(channelEvents.every((e) => Object.keys(e.data).every((k) => ['channel_id', 'type', 'label', 'from', 'to', 'by'].includes(k))));
  assert.deepEqual(viewed.filter((e) => e.type === 'grant_issued').map((e) => e.data.id), [viewerGrant.id]);
  assert.ok(!viewed.some((e) => e.type === 'untracked_seen'));
  await expect(403, 'PATCH', '/v1/agents/{ref}', { params: { ref: reviewer.id }, body: { artifacts: [] }, token: bob.token.token });
  const claimGrant = (await expect(201, 'POST', '/v1/grants', { body: { subject_type: 'claim', subject: { provider: 'tailscale', claim: 'domain', value: 'example.net' },
    role: 'viewer', object_type: 'space', object: { space: 'lab' }, expires_at: '2099-01-01T00:00:00Z' } })).grant;
  await expect(201, 'POST', '/v1/grants', { body: { subject_type: 'principal', subject: { principal: bob.principal.id }, role: 'member',
    object_type: 'tag', object: { space: 'work', tag: 'review' } } });
  await expect(422, 'POST', '/v1/grants', { body: { subject_type: 'claim', subject: { provider: 'tailscale', claim: 'domain', value: 'other.example' },
    role: 'viewer', object_type: 'space', object: { space: 'lab' } } });
  assert.equal((await expect(200, 'GET', '/v1/grants', { query: '?object=space:lab' })).grants.length, 2);
  await expect(200, 'GET', '/v1/grants', { query: `?object=agent:${reviewer.id}` });
  await expect(400, 'GET', '/v1/grants');
  await expect(204, 'DELETE', '/v1/grants/{id}', { params: { id: claimGrant.id } });
  await expect(404, 'DELETE', '/v1/grants/{id}', { params: { id: claimGrant.id } });
  const asMember = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: reviewer.id }, token: bob.token.token })).agent;
  assert.ok(asMember.channels.every((c) => 'config' in c), 'a member sees full channels');
  assert.equal((await expect(200, 'GET', '/v1/me', { token: bob.token.token })).grants.length, 2);
  await expect(204, 'DELETE', '/v1/grants/{id}', { params: { id: viewerGrant.id } });

  // -- tokens
  const scoped = await expect(201, 'POST', '/v1/tokens', { body: { scope: 'viewer' } });
  await expect(201, 'POST', '/v1/tokens', { body: { principal: laptop.id } });
  await expect(201, 'POST', '/v1/tokens');
  await expect(403, 'POST', '/v1/tokens', { body: { principal: boot.principal_id }, token: bob.token.token });
  await expect(403, 'POST', '/v1/tokens', { body: { scope: 'owner' }, token: scoped.token });
  await expect(204, 'DELETE', '/v1/tokens/{id}', { params: { id: scoped.id } });
  await expect(404, 'DELETE', '/v1/tokens/{id}', { params: { id: scoped.id } });

  // -- channel removal
  await expect(204, 'DELETE', '/v1/agents/{ref}/channels/{id}', { params: { ref: reviewer.id, id: buzz.id } });
  await expect(404, 'DELETE', '/v1/agents/{ref}/channels/{id}', { params: { ref: reviewer.id, id: buzz.id } });

  // -- usage: a report carrying usage, its ephemeral stream frame, the summed page, the metrics
  const live = new AbortController();
  const liveReader = (await fetch(`${base}/v1/stream`, { headers: { authorization: `Bearer ${boot.token}` }, signal: live.signal })).body.getReader();
  let liveText = '';
  const liveUntil = async (re) => { while (!re.test(liveText)) liveText += Buffer.from((await liveReader.read()).value).toString(); return re.exec(liveText); };
  await liveUntil(/^: rostr$/m);
  const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().replace('.000Z', 'Z');
  const session = '/home/alice/.claude/projects/-home-alice-src-app/S1.jsonl';
  const bucket = (o = {}) => ({ agent_id: reviewer.id, session, role: 'main', name: null, model: 'claude-sonnet-5-5', hour,
    input: 19728, output: 147, cache_read: 12416, cache_write: 0, reasoning: 10, cost: 0.217, ...o });
  node.send('NodeReport', report({ sessions: [], results: [], usage: [bucket(),
    bucket({ role: 'subagent', name: 'Explore', model: 'claude-haiku-5', session: session.replace('.jsonl', '/subagents/a1.jsonl'), cost: null })] }));
  const [, frameText, frameData] = await liveUntil(/(?:^|\n\n)(event: usage\ndata: (.*)\n\n)/);
  live.abort();
  assert.ok(!/^id: /m.test(frameText), 'a usage frame has no id');
  const usageFrame = JSON.parse(frameData);
  validate(schemaOf('UsageFrame'), usageFrame, 'GET /v1/stream usage frame');
  assert.deepEqual(usageFrame.agents.map((a) => [a.agent_id, a.input, a.cost]), [[reviewer.id, 2 * 19728, 0.217]]);
  const usageQuery = `?by=agent,space,node,role,name,model,hour,session&space=work&agent=reviewer&node=workstation&from=${hour}`;
  const usageAll = await expect(200, 'GET', '/v1/usage', { query: usageQuery });
  const usageFirst = await expect(200, 'GET', '/v1/usage', { query: `${usageQuery}&limit=1` });
  const usageLast = await expect(200, 'GET', '/v1/usage', { query: `${usageQuery}&limit=1&cursor=${usageFirst.next}` });
  assert.deepEqual([...usageFirst.rows, ...usageLast.rows], usageAll.rows);
  assert.equal(usageLast.next, null);
  await expect(400, 'GET', '/v1/usage', { query: '?limit=10001' });
  await expect(400, 'GET', '/v1/usage', { query: '?limit=1&cursor=invalid' });
  await expect(401, 'GET', '/v1/usage', { query: `${usageQuery}&limit=1&cursor=${usageFirst.next}`, token: null });
  assert.deepEqual(usageAll.rows.map((r) => [r.role, r.name, r.model, r.cost_complete]), [['main', null, 'claude-sonnet-5-5', true], ['subagent', 'Explore', 'claude-haiku-5', false]]);
  assert.deepEqual((await expect(200, 'GET', '/v1/usage')).rows.map((r) => [r.agent, r.input, r.cost, r.cost_complete]), [['reviewer', 2 * 19728, 0.217, false]]);
  await expect(400, 'GET', '/v1/usage', { query: '?by=colour' });
  await expect(404, 'GET', '/v1/usage', { query: '?space=nope' });
  assert.match(await expect(200, 'GET', '/metrics', { token: null }), /^rostr_usage_tokens_total\{space="work",agent="reviewer",role="subagent",type="input"\} 19728$/m);
  // more rows than an answer holds: a code of its own with the limit, so a client asks for less and does not take it for a mistake
  const earlier = new Date(Date.parse(hour) - 3_600_000).toISOString().replace('.000Z', 'Z');
  node.send('NodeReport', report({ report_id: 900, sessions: [], results: [],
    usage: Array.from({ length: 10_001 }, (_, i) => bucket({ role: 'helper', hour: earlier, session: `/s/${i}.jsonl`, input: 1, output: 0, cache_read: 0, reasoning: 0, cost: null })) }));
  assert.equal((await node.next('report_ack')).report_id, 900);
  const tooMany = await expect(400, 'GET', '/v1/usage', { query: `?by=session&from=${earlier}` });
  assert.deepEqual([tooMany.error, tooMany.limit], ['too_many_rows', 10_000]);
  const singleHour = `?by=session&from=${earlier}&to=${hour}&limit=10000`;
  const full = await expect(200, 'GET', '/v1/usage', { query: singleHour });
  assert.equal(full.rows.length, 10_000);
  const rest = await expect(200, 'GET', '/v1/usage', { query: `${singleHour}&cursor=${full.next}` });
  assert.deepEqual(rest.rows.map((r) => r.session), ['/s/9999.jsonl']);
  assert.equal(rest.next, null);
  assert.equal(new Set([...full.rows.map((r) => r.session), rest.rows[0].session]).size, 10_001);

  // -- registered agents: a report registers an untracked worktree pane (reporting to reviewer) and one in a plain folder (no
  // manager), links `other`, then retires the worker (worktree removed) and the other one (pane closed by hand)
  const worktree = '/home/alice/src/app-wt/CTO-68';
  const workerPane = { id: 'w3:p1', uid: uid('w3:p1'), workspace_label: 'CTO-68', cwd: worktree, kind: 'omp', name: 'cto-68',
    status: 'working', session_id: 'S9', agent_id: null };
  const notesPane = { id: 'w4:p1', uid: uid('w4:p1'), workspace_label: 'notes', cwd: '/home/alice/notes', kind: 'omp', name: null,
    status: 'idle', session_id: null, agent_id: null };
  const agentNamed = (name) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name);
  const revision = db.prepare('SELECT MAX(revision) r FROM agents WHERE node_id = ?').get(office.id).r; // the desired state the node has
  node.send('NodeReport', report({ sessions: [], results: [], revision, instances: [...report().instances, workerPane, notesPane], agent_changes: [
    { op: 'register', instance_id: 'w3:p1', name: 'CTO-68', space: 'work', kind: 'omp', cwd: worktree, profile: 'omp', workspace_label: 'CTO-68',
      session_id: 'S9', reports_to: reviewer.id },
    { op: 'register', instance_id: 'w4:p1', name: 'notes', space: 'work', kind: 'omp', cwd: '/home/alice/notes', profile: 'omp', workspace_label: 'notes',
      session_id: null, reports_to: null },
    { op: 'link', agent_id: adopted.id, reports_to: reviewer.id },
  ] }));
  await waitFor(() => agentNamed('CTO-68') && agentNamed('notes'));
  const worker = (await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: 'CTO-68' } })).agent;
  assert.deepEqual([worker.reports_to.name, worker.cwd], ['reviewer', worktree]);
  assert.equal((await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: 'notes' } })).agent.reports_to, null);
  assert.equal((await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: adopted.id } })).agent.reports_to.agent_id, reviewer.id);
  node.send('NodeReport', report({ sessions: [], results: [], agent_changes: [{ op: 'retire', agent_id: worker.id, cause: 'owner', reason: 'worktree_removed', path: worktree },
    { op: 'retire', agent_id: agentNamed('notes').id, cause: 'owner', reason: 'closed', instance_id: 'w4:p1' }] }));
  await waitFor(() => agentNamed('CTO-68').retired_at && agentNamed('notes').retired_at);

  // -- explicit expiration: failed cleanup stays live, successful cleanup uses the normal durable ACK flow
  const deadline = '2020-01-01T00:00:00.000Z';
  const expiring = (await expect(201, 'POST', '/v1/agents', { body: agentBody({ name: 'expiring', expires_at: deadline }) })).agent;
  node.send('NodeReport', report({ sessions: [], report_id: 1, results: [
    { seq: 3, agent_id: expiring.id, type: 'expire_failed', detail: { expires_at: deadline, instance_id: null, error: 'cleanup failed' } },
  ] }));
  assert.equal((await node.next('report_ack')).report_id, 1);
  assert.equal((await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: expiring.id } })).agent.retired_at, null);
  node.send('NodeReport', report({ sessions: [], report_id: 2, results: [
    { seq: 4, agent_id: expiring.id, type: 'expired', detail: { expires_at: deadline, instance_id: null } },
  ] }));
  assert.equal((await node.next('report_ack')).report_id, 2);
  assert.equal((await expect(200, 'GET', '/v1/agents/{ref}', { params: { ref: expiring.id } })).agent.status, 'retired');

  // -- sleep policy, a node's confirmed sleep decision, and an explicit operator wake
  const settings = '/v1/settings/sleep-after';
  assert.deepEqual(await expect(200, 'GET', settings), { sleep_after: null });
  await expect(401, 'GET', settings, { token: null });
  await expect(403, 'GET', settings, { token: office.token });
  await expect(403, 'PUT', settings, { token: bob.token.token, body: { sleep_after: '1s' } });
  await expect(400, 'PUT', settings, { body: { sleep_after: '0s' } });
  assert.deepEqual(await expect(200, 'PUT', settings, { body: { sleep_after: '60s' } }), { sleep_after: '60s' });
  assert.deepEqual(await expect(200, 'GET', settings, { token: bob.token.token }), { sleep_after: '60s' });
  const spaceSleep = '/v1/spaces/{ref}/sleep-after';
  const workSpace = { ref: 'work' };
  const viewerToken = (await expect(201, 'POST', '/v1/tokens', { body: { scope: 'viewer' } })).token;
  assert.deepEqual(await expect(200, 'GET', spaceSleep, { params: workSpace }), { sleep_after: null });
  await expect(401, 'GET', spaceSleep, { params: workSpace, token: null });
  await expect(403, 'GET', spaceSleep, { params: workSpace, token: office.token });
  await expect(404, 'GET', spaceSleep, { params: { ref: 'no-such-space' } });
  await expect(403, 'PUT', spaceSleep, { params: workSpace, token: viewerToken, body: { sleep_after: '30m' } });
  await expect(400, 'PUT', spaceSleep, { params: workSpace, body: { sleep_after: '0s' } });
  await expect(404, 'PUT', spaceSleep, { params: { ref: 'no-such-space' }, body: { sleep_after: '30m' } });
  assert.deepEqual(await expect(200, 'PUT', spaceSleep, { params: workSpace, body: { sleep_after: '30m' } }), { sleep_after: '30m' });
  assert.deepEqual(await expect(200, 'GET', spaceSleep, { params: workSpace, token: viewerToken }), { sleep_after: '30m' });
  assert.deepEqual(await expect(200, 'PUT', spaceSleep, { params: workSpace, body: { sleep_after: 'never' } }), { sleep_after: 'never' });
  assert.deepEqual(await expect(200, 'PUT', spaceSleep, { params: workSpace, body: { sleep_after: null } }), { sleep_after: null });
  const sleeper = (await expect(201, 'POST', '/v1/agents', {
    body: agentBody({ name: 'sleeper', kind: 'omp', profile: 'omp', sleep_after: '1s' }),
  })).agent;
  const params = { ref: sleeper.id };
  const agentPath = '/v1/agents/{ref}';
  const edited = (await expect(200, 'PATCH', agentPath, { params, body: { notes: 'Keep my override' } })).agent;
  assert.equal(edited.sleep_after, '1s');
  const instance_id = 'w5:p1';
  const instance = { agent_id: sleeper.id, id: instance_id, uid: uid(instance_id), kind: 'omp', cwd: sleeper.cwd,
    status: 'idle', focused: false, session_id: 'sleep-session', name: 'sleeper' };
  clockOffset = 2000;
  const instances = [...report().instances, instance];
  node.send('NodeReport', report({ instances, report_id: 3, sessions: [{ agent_id: sleeper.id, session_id: instance.session_id }], results: [] }));
  assert.equal((await node.next('report_ack')).report_id, 3);
  const ready = model.desiredFor(office.id);
  const sleeperRevision = ready.agents.find((a) => a.id === sleeper.id).revision;
  node.send('NodeReport', report({ instances, report_id: 4, revision: ready.revision, sessions: [], results: [], sleep_requests: [
    { agent_id: sleeper.id, instance_id, uid: instance.uid, revision: sleeperRevision, sleep_after: '1s' },
  ] }));
  assert.equal((await node.next('report_ack')).report_id, 4);
  await waitFor(() => node.frames.some((f) => f.type === 'desired' && f.sleep_after === '60s' &&
    f.agents.some((a) => a.id === sleeper.id && a.asleep_at && a.sleep_uid === instance.uid)));
  const pending = (await expect(200, 'GET', agentPath, { params })).agent;
  assert.equal(pending.status, 'idle');
  assert.ok(pending.asleep_at);
  assert.deepEqual((await expect(200, 'GET', '/v1/agents', { query: '?status=asleep' })).agents, []);
  const screen = { ...instance, status: 'asleep', kind: null, session_id: null, name: null };
  node.send('NodeReport', report({ instances: [...report().instances, screen], report_id: 5, sessions: [], results: [] }));
  assert.equal((await node.next('report_ack')).report_id, 5);
  const sleeping = (await expect(200, 'GET', '/v1/agents', { query: '?status=asleep' })).agents;
  assert.deepEqual(sleeping.map((a) => a.id), [sleeper.id]);
  assert.equal(sleeping[0].sleep_reason, 'idle 1s');
  assert.ok(sleeping[0].asleep_at && sleeping[0].idle_since);
  await expect(409, 'PATCH', agentPath, { params, body: { cwd: '/elsewhere' } });
  for (const method of ['PATCH', 'PUT']) {
    const body = method === 'PATCH' ? { resume: false } : agentBody({ name: 'sleeper', kind: 'omp', profile: 'omp', resume: false });
    assert.match((await expect(409, method, agentPath, { params, body })).detail, /wake the agent before disabling resume/);
  }
  const channelPath = `${agentPath}/channels`;
  const sleeperBuzz = { type: 'buzz', config: { identity: 'sleeper' } };
  assert.match((await expect(409, 'POST', channelPath, { params, body: sleeperBuzz })).detail, /wake the agent before adding a Buzz channel/);
  const { channel } = await expect(201, 'POST', channelPath, { params, body: { type: 'other', config: {} } });
  const changeType = { params: { ...params, id: channel.id }, body: sleeperBuzz };
  await expect(409, 'PUT', `${channelPath}/{id}`, changeType);
  assert.deepEqual(await expect(200, 'PUT', settings, { body: { sleep_after: null } }), { sleep_after: null });
  assert.equal((await expect(200, 'GET', agentPath, { params })).agent.asleep_at, sleeping[0].asleep_at);
  const awake = (await expect(200, 'POST', `${agentPath}/wake`, { params })).agent;
  assert.equal(awake.asleep_at, null);
  assert.ok(awake.last_wake_at);
  assert.equal((await expect(200, 'POST', `${agentPath}/wake`, { params })).agent.revision, awake.revision);
  assert.equal((await expect(200, 'PATCH', agentPath, { params, body: { resume: false } })).agent.resume, false);
  assert.equal((await expect(200, 'PUT', `${channelPath}/{id}`, changeType)).channel.type, 'buzz');
  assert.equal((await expect(201, 'POST', channelPath, { params, body: sleeperBuzz })).channel.type, 'buzz');
  assert.equal((await expect(200, 'PATCH', agentPath, { params, body: { sleep_after: 'never' } })).agent.sleep_after, 'never');
  assert.equal((await expect(200, 'PUT', agentPath, {
    params, body: agentBody({ name: 'sleeper', kind: 'omp', profile: 'omp' }),
  })).agent.sleep_after, null);
  const sleepEvents = (await expect(200, 'GET', '/v1/events', { query: `?agent=${sleeper.id}` })).events;
  assert.deepEqual(sleepEvents.filter((e) => e.type === 'slept' || e.type === 'woke').map((e) => [e.type, e.data.reason]),
    [['slept', 'idle 1s'], ['woke', 'operator']]);

  // -- a node whose host launches nothing, describes its own agents and keeps a record of what it ended (a T3 Code
  // environment): no agent is placed there; a thread it shows is registered once the node may, follows its
  // instance, is retired when the host ends it and comes back under the same id
  const t3 = connect(laptop.token);
  await t3.opened;
  t3.send('NodeHello', { type: 'hello', protocol: 2, host: { type: 't3code', id: 'env-1', can: [], describes: 'host', durable: true, reads: ['model'] },
    versions: { node: '0.2.0', t3code: '0.1.13' }, channel_types: ['t3-thread'], profiles: [], accepted_spaces: ['work'], may_sleep: true, ssh_target: null, last_revision: 0 });
  await t3.next('desired');
  assert.equal((await expect(409, 'POST', '/v1/agents', { body: agentBody({ name: 'placed', node: laptop.id }) })).error, 'host_cannot_launch');
  assert.equal((await expect(409, 'PATCH', agentPath, { params: { ref: reviewer.id }, body: { node: laptop.id } })).error, 'host_cannot_launch');
  const thread = { id: 'thread-1', workspace_label: 'app', cwd: '/home/alice/src/app', kind: 'gemini', name: 'New thread', profile: 'gemini-work',
    status: 'idle', session_id: 'thread-1', agent_id: null, links: { web: 'https://t3.example.net/env-1/thread-1' } };
  const threadItem = { op: 'register', instance_id: 'thread-1', name: 'New thread', space: 'work', kind: 'gemini', cwd: thread.cwd, profile: 'gemini-work',
    workspace_label: 'app', session_id: 'thread-1', reports_to: null };
  let t3Reports = 0;
  const t3Report = async (o) => {
    t3.send('NodeReport', { type: 'report', report_id: ++t3Reports, revision: model.desiredFor(laptop.id).revision, instances: [thread], conflicts: [], channels: [],
      sessions: [], results: [], ...o });
    assert.equal((await t3.next('report_ack')).report_id, t3Reports);
  };
  await t3Report({ agent_changes: [threadItem] }); // accepted space, but nobody said this node may fill it
  const laptopNode = (await expect(200, 'GET', '/v1/nodes/{id}', { params: { id: laptop.id } })).node;
  assert.deepEqual(laptopNode.host, { type: 't3code', id: 'env-1', can: [], describes: 'host', durable: true, reads: ['model'] });
  assert.deepEqual(laptopNode.untracked, [{ instance_id: 'thread-1', kind: 'gemini', name: 'New thread', cwd: thread.cwd, workspace_label: 'app', profile: 'gemini-work', status: 'idle' }]);
  await expect(201, 'POST', '/v1/grants', { body: { subject_type: 'principal', subject: { principal: laptop.id }, role: 'operator', object_type: 'space', object: { space: 'work' } } });
  await t3Report({ agent_changes: [threadItem] });
  const [threadAgent] = (await expect(200, 'GET', '/v1/agents', { query: `?node=${laptop.id}` })).agents;
  assert.deepEqual([threadAgent.name, threadAgent.kind, threadAgent.profile, threadAgent.relaunch_on_exit], ['New thread', 'gemini', 'gemini-work', false]);
  const boundThread = { ...thread, agent_id: threadAgent.id, name: 'Fix the build' };
  const threadChannel = { agent_id: threadAgent.id, type: 't3-thread', source: 'observed', config: { environment_id: 'env-1', thread_id: 'thread-1' },
    display: { text: 'thread Fix the build on laptop', commands: { show: ['t3', 'thread', 'show', 'thread-1'] } }, label: 'Fix the build' };
  await t3Report({ instances: [boundThread], channels: [threadChannel], agent_changes: [{ op: 'describe', agent_id: threadAgent.id, name: 'Fix the build', workspace_label: 'app 2' }] });
  const threadRef = { params: { ref: threadAgent.id } };
  const followed = (await expect(200, 'GET', agentPath, threadRef)).agent;
  assert.deepEqual([followed.name, followed.workspace_label, followed.links.web, followed.channels.map((c) => [c.type, c.label])],
    ['Fix the build', 'app 2', thread.links.web, [['t3-thread', 'Fix the build']]]);
  assert.deepEqual((await expect(200, 'GET', '/v1/agents', { query: `?node=${laptop.id}` })).agents[0].channels,
    [{ id: followed.channels[0].id, type: 't3-thread', source: 'observed', label: 'Fix the build', state: 'ok' }]);
  assert.match((await expect(409, 'PATCH', agentPath, { ...threadRef, body: { name: 'mine' } })).detail, /are its instance's/);
  await t3Report({ instances: [], agent_changes: [{ op: 'retire', agent_id: threadAgent.id, cause: 'owner', reason: 'settled', instance_id: 'thread-1' }] });
  assert.equal((await expect(200, 'GET', agentPath, threadRef)).agent.status, 'retired');
  await t3Report({ instances: [{ ...thread, name: 'Fix the build' }], agent_changes: [{ ...threadItem, name: 'Fix the build' }] }); // reopened in T3
  const again = (await expect(200, 'GET', agentPath, threadRef)).agent;
  assert.deepEqual([again.id, again.retired_at, again.status], [threadAgent.id, null, 'idle']);
  // adopting what such a node shows: the name and the profile are the instance's
  await t3Report({ instances: [boundThread, { ...thread, id: 'thread-2', name: 'Another', session_id: 'thread-2', links: {} }] });
  const adoptedThread = (await expect(201, 'POST', '/v1/agents/adopt', { body: { node: laptop.id, instance_id: 'thread-2', space: 'work' } })).agent;
  assert.deepEqual([adoptedThread.name, adoptedThread.kind, adoptedThread.profile, adoptedThread.session_id], ['Another', 'gemini', 'gemini-work', 'thread-2']);
  // rebinding an existing agent from herdr onto t3code (taking over adoptedThread), and back onto herdr
  const reboundThread = (await expect(200, 'POST', '/v1/agents/{ref}/rebind', {
    params: { ref: reviewer.id }, body: { node: laptop.id, instance_id: 'thread-2', takeover: true },
  })).agent;
  assert.deepEqual([reboundThread.id, reboundThread.node_id, reboundThread.name, reboundThread.kind], [reviewer.id, laptop.id, 'Another', 'gemini']);
  await expect(200, 'POST', '/v1/agents/{ref}/rebind', {
    params: { ref: reviewer.id }, body: { node: laptop.id, instance_id: 'thread-2', expect_cwd: thread.cwd, takeover_registered: true, relaunch_on_exit: true },
  });
  const backToHerdr = (await expect(200, 'POST', '/v1/agents/{ref}/rebind', {
    params: { ref: reviewer.id }, body: { node: office.id, instance_id: 'w1:p1', profile: 'claude', name: 'reviewer' },
  })).agent;
  assert.deepEqual([backToHerdr.id, backToHerdr.node_id, backToHerdr.name, backToHerdr.profile], [reviewer.id, office.id, 'reviewer', 'claude']);
  t3.ws.close();
  await waitFor(() => !model.nodeRow(laptop.id).connected); // its node_disconnected is in the log before the page below is read

  // -- events: the page and the stream
  const page = await expect(200, 'GET', '/v1/events', { query: '?since=0&limit=1000' });
  const types = new Set(page.events.map((e) => e.type));
  for (const type of ['agent_created', 'adopted', 'agent_changed', 'agent_rebound', 'agent_retired', 'session_recorded', 'channel_added', 'channel_failed',
    'channel_attached', 'channel_removed', 'address_changed', 'status_changed', 'conflict', 'untracked_seen', 'launched', 'launch_refused',
    'node_enrolled', 'node_connected', 'grant_issued', 'grant_revoked', 'credential_revoked', 'principal_created', 'reports_to_changed',
    'schedule_created', 'schedule_changed', 'schedule_removed', 'inference_changed', 'expire_failed', 'sleep_after_changed', 'agent_restored']) assert.ok(types.has(type), type);
  assert.deepEqual(page.events.filter((e) => e.agent_id === threadAgent.id && /^agent_|^adopted$/.test(e.type)).map((e) => [e.type, e.data.by, e.data.cause ?? e.data.reason ?? null]),
    [['adopted', 'node', 'seen'], ['agent_changed', 'node', null], ['agent_retired', 'node', 'owner'], ['agent_restored', 'node', null]]);
  await expect(200, 'GET', '/v1/events', { query: `?agent=reviewer&space=work&since=1&limit=5` });
  await expect(404, 'GET', '/v1/events', { query: '?space=nope' });
  const newest = await expect(200, 'GET', '/v1/events', { query: '?order=desc&limit=3' });
  assert.deepEqual(newest.events.map((e) => e.seq), page.events.slice(-3).reverse().map((e) => e.seq));
  assert.equal(newest.next, page.next);
  assert.equal(newest.prev, newest.events.at(-1).seq);
  const previous = await expect(200, 'GET', '/v1/events', { query: `?before=${newest.prev}&limit=3` });
  assert.deepEqual(previous.events.map((e) => e.seq), page.events.slice(-6, -3).reverse().map((e) => e.seq));
  await expect(400, 'GET', '/v1/events', { query: '?before=nope' });
  assert.equal((await expect(200, 'GET', '/v1/events', { query: '?limit=-1' })).events.length, 1);
  await expect(400, 'GET', '/v1/events', { query: '?order=sideways' });
  await expect(400, 'GET', '/v1/stream', { query: '?since=abc' });

  const ac = new AbortController();
  const res = await fetch(`${base}/v1/stream?since=0`, { headers: { authorization: `Bearer ${boot.token}` }, signal: ac.signal });
  conform('GET', '/v1/stream', res.status, res.headers.get('content-type'), '');
  const reader = res.body.getReader();
  const last = page.events.at(-1).seq;
  let text = '';
  while (!text.includes(`id: ${last}\n`)) text += Buffer.from((await reader.read()).value).toString();
  ac.abort();
  const frames = text.split('\n\n').filter((f) => f.startsWith('id: '));
  assert.ok(frames.length >= page.events.length);
  for (const f of frames) {
    const [, id, type, data] = /^id: (\d+)\nevent: (\w+)\ndata: (.*)$/.exec(f);
    const event = JSON.parse(data);
    assert.equal(event.seq, Number(id));
    assert.equal(event.type, type);
    validate(schemaOf('Event'), event, `GET /v1/stream event ${type}`);
  }

  // -- a frame error over the socket
  const early = connect(laptop.token);
  await early.opened;
  early.ws.send(JSON.stringify({ type: 'report', instances: [] }));
  assert.equal((await early.next('error')).error, 'hello_required');

  assert.deepEqual(frameErrors, []);
  const ops = Object.entries(SPEC.paths).flatMap(([p, item]) => METHODS.filter((m) => item[m]).map((m) => opKey(m, p)));
  assert.deepEqual(ops.filter((k) => !succeeded.has(k)), [], 'operations without a validated success response');
  for (const e of ['400 bad_request', '400 too_many_rows', '401 unauthorized', '403 forbidden', '404 not_found', '409 conflict', '409 ambiguous', '409 no_channel', '409 host_cannot_launch', '422 invalid']) {
    assert.ok(errors.has(e), `no ${e} response exercised`);
  }
});
