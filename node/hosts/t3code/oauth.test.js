'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { PassThrough } = require('node:stream');
const { discover, begin, answerIn, signIn, writeCredential, readCredential } = require('./oauth');
const { startFakeT3 } = require('../../../test/harness/bin/fake-t3');

async function environment(t, state = { environmentId: 'env-1', projects: [], providers: [], threads: [] }) {
  const t3 = await startFakeT3(() => state);
  t.after(t3.close);
  return { t3, state };
}
// What the owner's browser does with the address: opens it and is sent back with the approval (or the refusal).
const approve = async (authorizeUrl) => new URL((await fetch(authorizeUrl, { redirect: 'manual' })).headers.get('location'));

test('discover: where the environment says its MCP endpoint is protected, and by whom', async (t) => {
  const { t3 } = await environment(t);
  assert.deepEqual(await discover(`${t3.url}/mcp`), {
    resource: `${t3.url}/mcp`, issuer: t3.url, authorize: `${t3.url}/oauth/mcp/authorize`, token: `${t3.url}/oauth/mcp/token`, register: `${t3.url}/oauth/mcp/register`,
  });
  await assert.rejects(discover('http://127.0.0.1:1'), /finding the sign-in: http:\/\/127\.0\.0\.1:1\/\.well-known\/oauth-protected-resource\/mcp does not answer/);
});

test('begin and finish: a read-only sign-in with PKCE, good for as long as the environment says', async (t) => {
  const { t3, state } = await environment(t);
  state.lifetimeSeconds = 3600;
  const flow = await begin({ url: t3.url, clientName: 'rostr (workstation)', redirectUri: 'http://127.0.0.1:4321/callback', now: () => Date.parse('2026-10-06T12:00:00Z') });
  const asked = new URL(flow.authorizeUrl).searchParams;
  assert.deepEqual([asked.get('response_type'), asked.get('scope'), asked.get('resource'), asked.get('code_challenge_method'), asked.get('redirect_uri')],
    ['code', 'orchestration:read', `${t3.url}/mcp`, 'S256', 'http://127.0.0.1:4321/callback']);
  const back = await approve(flow.authorizeUrl);
  const credential = await flow.finish(Object.fromEntries(back.searchParams));
  assert.deepEqual({ ...credential, access_token: typeof credential.access_token }, {
    url: t3.url, issuer: t3.url, resource: `${t3.url}/mcp`, access_token: 'string', scope: 'orchestration:read',
    obtained_at: '2026-10-06T12:00:00.000Z', expires_at: '2026-10-06T13:00:00.000Z',
  });
  // the code is good once, and only with this sign-in's verifier
  await assert.rejects(flow.finish(Object.fromEntries(back.searchParams)), /completing the sign-in: .* HTTP 400 invalid_grant/);
});

test('the OAuth exchange rejects a grant broader than read-only', async (t) => {
  const { t3 } = await environment(t);
  const flow = await begin({
    url: t3.url, clientName: 'rostr', redirectUri: 'http://127.0.0.1:4321/callback',
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      if (!url.endsWith('/oauth/mcp/token')) return res;
      return Response.json({ ...await res.json(), scope: 'orchestration:read orchestration:operate' });
    },
  });
  await assert.rejects(flow.finish(Object.fromEntries((await approve(flow.authorizeUrl)).searchParams)), /expected only orchestration:read access/);
});

test('finish refuses an answer that is not this sign-in\'s: a refusal, another state, another issuer', async (t) => {
  const { t3, state } = await environment(t);
  const flow = await begin({ url: t3.url, clientName: 'rostr', redirectUri: 'http://127.0.0.1:1/callback' });
  const answer = Object.fromEntries((await approve(flow.authorizeUrl)).searchParams);
  await assert.rejects(flow.finish({ ...answer, state: 'another' }), /not for this sign-in/);
  await assert.rejects(flow.finish({ ...answer, iss: 'http://elsewhere.example.net' }), /came from http:\/\/elsewhere\.example\.net/);
  await assert.rejects(flow.finish({ state: answer.state }), /not for this sign-in/);
  state.deny = true;
  const refused = Object.fromEntries((await approve(flow.authorizeUrl)).searchParams);
  await assert.rejects(flow.finish(refused), /the sign-in was not approved: access_denied/);
  await assert.rejects(begin({ url: t3.url, clientName: 'rostr', redirectUri: 'http://workstation.example.net/callback' }),
    /registering with the environment: .* HTTP 400 invalid_redirect_uri \(Redirect URIs must be https, or http on localhost/);
});

test('signIn: says where to approve, and takes the approval on this computer\'s loopback', async (t) => {
  const { t3 } = await environment(t);
  const said = [];
  const done = signIn({ url: t3.url, clientName: 'rostr (workstation)', input: new PassThrough(), say: (text) => {
    said.push(text);
    fetch(/^\s+(http\S+)$/m.exec(text)[1]).then((res) => res.text()).then((page) => said.push(page)); // the browser follows the redirect back
  } });
  const credential = await done;
  assert.equal(credential.scope, 'orchestration:read');
  assert.match(said[0], /Approve read-only access for rostr at this address/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(said[1], 'rostr is signed in. You can close this page.\n');
});

test('signIn: a browser on another computer cannot reach the loopback; the address it ended on, pasted, completes the sign-in', async (t) => {
  const { t3 } = await environment(t);
  const input = new PassThrough();
  const done = signIn({ url: t3.url, clientName: 'rostr', input, say: async (text) => {
    const back = await approve(/^\s+(http\S+)$/m.exec(text)[1]); // not followed: that browser has no way to this computer
    input.write('what is this\n');
    input.write(`${back.href}\n`);
  } });
  assert.equal(typeof (await done).access_token, 'string');
});

test('signIn: a refusal ends it; nobody approving ends it too', async (t) => {
  const { t3, state } = await environment(t);
  state.deny = true;
  await assert.rejects(signIn({ url: t3.url, clientName: 'rostr', input: new PassThrough(), say: (text) => { fetch(/^\s+(http\S+)$/m.exec(text)[1]); } }),
    /the sign-in was not approved: access_denied/);
  await assert.rejects(signIn({ url: t3.url, clientName: 'rostr', input: new PassThrough(), say: () => {}, waitMs: 30 }), /nobody approved the sign-in in time/);
});

test('pairing codes are not sent to a plain HTTP address off loopback', async () => {
  await assert.rejects(signIn({ url: 'http://t3.example.net', pairingCode: 'READ-Q8RZ3NWD5KTC' }),
    /requires an HTTPS or loopback host URL/);
});

test('rostr-node login reads a one-time pairing code from stdin and writes a read-only sign-in without a browser', async (t) => {
  const { t3, state } = await environment(t);
  state.pairingCode = 'READ-Q8RZ3NWD5KTC';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-pairing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'node.t3.toml'), credentialFile = path.join(dir, 'node.t3.host.json');
  fs.writeFileSync(file, `server = "http://127.0.0.1:1"\nnode_id = "test"\naccepted_spaces = []\n[host]\ntype = "t3code"\nurl = "${t3.url}"\n`);
  const bin = path.resolve(__dirname, '../../../bin/rostr-node');
  const run = (code, ...args) => new Promise((resolve) => {
    const cmd = execFile(process.execPath, [bin, 'login', '--config', file, '--pairing-code-stdin', ...args], { timeout: 3000 },
      (err, stdout, stderr) => resolve({ status: err?.code ?? 0, stdout, stderr }));
    cmd.stdin.end(code);
  });

  const argv = await run('', state.pairingCode);
  assert.equal(argv.status, 2);
  assert.ok(!argv.stderr.includes(state.pairingCode));
  const empty = await run('\n');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /provide one T3 Code pairing code on standard input/);
  const invalid = await run('invalid-code\n');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /approving with a pairing code.*HTTP 400/);
  assert.equal(fs.existsSync(credentialFile), false);

  const approved = await run(` ${state.pairingCode}\n`);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.stderr, '');
  assert.match(approved.stdout, /^signed in: wrote .* \(0600\), good until /);
  const saved = readCredential(credentialFile);
  assert.equal(saved.environment_id, state.environmentId);
  assert.equal(saved.scope, 'orchestration:read');
  assert.equal(fs.statSync(credentialFile).mode & 0o777, 0o600);

  const spent = await run(`${state.pairingCode}\n`);
  assert.equal(spent.status, 1);
  assert.match(spent.stderr, /approving with a pairing code.*HTTP 400/);
  assert.ok(!spent.stderr.includes(state.pairingCode));
  assert.deepEqual(readCredential(credentialFile), saved);
});

test('answerIn: what an approval sent back, out of the address the browser was sent to', () => {
  assert.deepEqual(answerIn(' http://127.0.0.1:4321/callback?code=abc&state=s1&iss=http%3A%2F%2Flocalhost%3A3773 \n'), { code: 'abc', state: 's1', iss: 'http://localhost:3773' });
  assert.deepEqual(answerIn('http://127.0.0.1:4321/callback?error=access_denied&state=s1'), { state: 's1', error: 'access_denied' });
  assert.equal(answerIn('http://127.0.0.1:4321/callback'), null);
  assert.equal(answerIn('yes'), null);
});

test('the credential file is private and read back as written; a missing or broken one is no sign-in', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-t3-')), 'rostr');
  const file = path.join(dir, 'node.t3.host.json');
  assert.equal(readCredential(file), null);
  const old = process.umask(0o022);
  try { writeCredential(file, { access_token: 'secret', expires_at: null }); } finally { process.umask(old); }
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readCredential(file), { access_token: 'secret', expires_at: null });
  fs.chmodSync(file, 0o644);
  writeCredential(file, { access_token: 'next' }); // a sign-in again makes it private again
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, '{"access_token": 7}');
  assert.equal(readCredential(file), null);
  fs.writeFileSync(file, 'not json');
  assert.equal(readCredential(file), null);
});
