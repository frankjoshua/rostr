'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mcpClient, McpError, responseIn } = require('./mcp');
const { begin } = require('./oauth');
const { startFakeT3, thread } = require('../../../test/harness/bin/fake-t3');

const world = () => ({
  environmentId: 'env-1', projects: [{ id: 'p1', title: 'app', workspaceRoot: '/home/alice/app' }], providers: [{ providerInstanceId: 'codex', driverKind: 'codex' }],
  threads: [thread({ threadId: 't1', projectId: 'p1', title: 'Fix the build' })],
});
// A fake environment and a client signed in to it as an outside program is.
async function signedIn(t, state = world()) {
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  const flow = await begin({ url: t3.url, clientName: 'rostr (test)', redirectUri: 'http://127.0.0.1:1/callback' });
  const back = new URL((await fetch(flow.authorizeUrl, { redirect: 'manual' })).headers.get('location'));
  const credential = await flow.finish(Object.fromEntries(back.searchParams));
  const client = (over = {}) => mcpClient({ url: `${t3.url}/mcp`, token: () => credential.access_token, clientInfo: { name: 'rostr', version: '0' }, ...over });
  return { t3, state, credential, client, mcp: client() };
}
const codeOf = async (promise) => { try { await promise; } catch (e) { assert.ok(e instanceof McpError, e.stack); return e.code; } return 'no error'; };

test('call: opens the session on first use, then answers with the tool\'s structured result, as JSON or as an event stream', async (t) => {
  const w = await signedIn(t);
  assert.equal((await w.mcp.call('t3_environment_read')).environmentId, 'env-1');
  assert.deepEqual((await w.mcp.call('t3_thread_list', { allProjects: true })).threads.map((x) => x.threadId), ['t1']);
  w.state.sse = true; // the server may answer any request with a stream that carries other messages first
  assert.equal((await w.mcp.call('t3_thread_read', { threadId: 't1' })).thread.title, 'Fix the build');
  assert.deepEqual(w.t3.calls.map(([tool]) => tool), ['t3_environment_read', 't3_thread_list', 't3_thread_read']);
});

test('call: a tool that fails says so with the server\'s own code; an unknown tool is the server\'s refusal', async (t) => {
  const w = await signedIn(t);
  const gone = await w.mcp.call('t3_thread_read', { threadId: 'nope' }).catch((e) => e);
  assert.deepEqual([gone.code, gone.failure, gone.message], ['tool', { code: 'thread_not_found', message: 'Thread nope is no longer available.' }, 't3_thread_read: Thread nope is no longer available.']);
  const unknown = await w.mcp.call('t3_fly').catch((e) => e);
  assert.deepEqual([unknown.code, unknown.rpcCode], ['rpc', -32602]);
});

test('call: a refused sign-in, an environment that does not answer and one that is something else are told apart', async (t) => {
  const w = await signedIn(t);
  assert.equal(await codeOf(w.client({ token: () => 'not-a-token' }).call('t3_environment_read')), 'unauthorized');
  assert.equal(await codeOf(mcpClient({ url: 'http://127.0.0.1:1/mcp', token: () => 'x', clientInfo: {} }).call('t3_environment_read')), 'unreachable');
  assert.equal(await codeOf(w.client({ url: `${w.t3.url}/elsewhere` }).call('t3_environment_read')), 'http');
  const html = w.client({ fetch: async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) });
  assert.equal(await codeOf(html.call('t3_environment_read')), 'protocol');
  // a failed start is tried again by the next call
  let down = true;
  const flaky = w.client({ fetch: (...args) => (down ? Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })) : fetch(...args)) });
  const refused = await flaky.call('t3_environment_read').catch((e) => e);
  assert.match(refused.message, /does not answer: ECONNREFUSED/);
  down = false;
  assert.equal((await flaky.call('t3_environment_read')).environmentId, 'env-1');
});

test('call: a server that forgot the session (it restarted) is opened anew, once, and the call goes through', async (t) => {
  const w = await signedIn(t);
  await w.mcp.call('t3_environment_read');
  w.state.forgetSessions = true;
  assert.equal((await w.mcp.call('t3_environment_read')).environmentId, 'env-1');
});

test('the bearer is read for every request: a new sign-in applies without a new client', async (t) => {
  const w = await signedIn(t);
  let token = 'stale';
  const mcp = w.client({ token: () => token });
  assert.equal(await codeOf(mcp.call('t3_environment_read')), 'unauthorized');
  token = w.credential.access_token;
  assert.equal((await mcp.call('t3_environment_read')).environmentId, 'env-1');
});

test('responseIn: the answer with that id out of an event stream, whatever comes before it', () => {
  const stream = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\n: keep-alive\n\nevent: message\r\ndata: {"jsonrpc":"2.0","id":7,\r\ndata: "result":{"ok":true}}\r\n\r\n';
  assert.deepEqual(responseIn(stream, 7), { jsonrpc: '2.0', id: 7, result: { ok: true } });
  assert.equal(responseIn(stream, 8), null);
  assert.equal(responseIn('data: not json\n\n', 1), null);
});
