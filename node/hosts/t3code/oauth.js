'use strict';
// Signing in to a T3 Code environment as an outside program (T3's docs, "Outside agents"): OAuth with PKCE against
// the environment's own authorization server, for read-only access. The owner approves on the sign-in page
// or supplies a pairing code directly to the same approval endpoint.
// A sign-in lasts as long as the environment says (30 days); there is no refresh, it is approved again.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const SCOPE = 'orchestration:read';
const b64 = (buffer) => buffer.toString('base64url');

async function json(fetch, url, init, what) {
  let res;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }); } catch (e) {
    throw new Error(`${what}: ${url} does not answer (${e.cause?.code || e.message})`);
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || body === null || typeof body !== 'object') {
    throw new Error(`${what}: ${url} answered HTTP ${res.status}${body?.error ? ` ${body.error}${body.error_description ? ` (${body.error_description})` : ''}` : ''}`);
  }
  return body;
}

// Where the environment at `url` says its MCP endpoint is protected and by whom (RFC 9728, RFC 8414).
async function discover(url, fetch = globalThis.fetch) {
  const origin = new URL(url).origin;
  const resource = await json(fetch, `${origin}/.well-known/oauth-protected-resource/mcp`, {}, 'finding the sign-in');
  const issuer = resource.authorization_servers?.[0];
  if (typeof issuer !== 'string' || typeof resource.resource !== 'string') throw new Error(`finding the sign-in: ${origin} names no authorization server`);
  const server = await json(fetch, `${issuer.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`, {}, 'finding the sign-in');
  for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
    if (typeof server[key] !== 'string') throw new Error(`finding the sign-in: ${issuer} gives no ${key}`);
  }
  return { resource: resource.resource, issuer: server.issuer ?? issuer, authorize: server.authorization_endpoint, token: server.token_endpoint, register: server.registration_endpoint };
}

// One sign-in: register this client for `redirectUri`, and give the address to approve at plus `finish`, which
// trades what the approval sent back ({code, state, iss?}) for the credential.
async function begin({ url, clientName, redirectUri, fetch = globalThis.fetch, now = Date.now }) {
  const meta = await discover(url, fetch);
  const client = await json(fetch, meta.register, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }, 'registering with the environment');
  if (typeof client.client_id !== 'string') throw new Error('registering with the environment: no client id came back');
  const verifier = b64(crypto.randomBytes(32)), state = b64(crypto.randomBytes(16));
  const authorization = {
    response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state, resource: meta.resource,
    code_challenge: b64(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  };
  const authorizeUrl = new URL(meta.authorize);
  authorizeUrl.search = new URLSearchParams({ ...authorization, scope: SCOPE });
  async function finish(answer) {
    if (answer.error) throw new Error(`the sign-in was not approved: ${answer.error}${answer.error_description ? ` (${answer.error_description})` : ''}`);
    if (!answer.code || answer.state !== state) throw new Error('that answer is not for this sign-in (start again)');
    if (answer.iss && answer.iss !== meta.issuer) throw new Error(`that answer came from ${answer.iss}, not ${meta.issuer}`);
    const granted = await json(fetch, meta.token, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: answer.code, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier, resource: meta.resource }),
    }, 'completing the sign-in');
    if (typeof granted.access_token !== 'string') throw new Error('completing the sign-in: no access token came back');
    if (granted.scope !== SCOPE) throw new Error(`completing the sign-in: expected only ${SCOPE} access`);
    const lifetime = Number.isFinite(granted.expires_in) ? granted.expires_in * 1000 : null;
    return {
      url: new URL(url).origin, issuer: meta.issuer, resource: meta.resource, access_token: granted.access_token, scope: granted.scope,
      obtained_at: new Date(now()).toISOString(), expires_at: lifetime === null ? null : new Date(now() + lifetime).toISOString(),
    };
  }
  return { authorizeUrl: authorizeUrl.href, authorization, finish };
}

// What an approval sent back, out of the address the browser was sent to (the page a person may paste when the
// browser runs on another computer than this one). null when the text is no such address.
function answerIn(text) {
  let url;
  try { url = new URL(text.trim()); } catch { return null; }
  const q = url.searchParams;
  return q.has('code') || q.has('error') ? Object.fromEntries(['code', 'state', 'iss', 'error', 'error_description'].filter((k) => q.has(k)).map((k) => [k, q.get(k)])) : null;
}

// A pairing code goes to T3's own decision endpoint (the same JSON the connect-agent page sends). The reply
// contains the redirect address, so there is no need to visit it or listen for it.
async function approveWithCode({ url, clientName, fetch, pairingCode }) {
  const code = pairingCode.trim();
  if (!/^\S+$/.test(code)) throw new Error('provide one T3 Code pairing code on standard input');
  const origin = new URL(url);
  if (origin.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('a T3 Code pairing code requires an HTTPS or loopback host URL');
  }
  const flow = await begin({ url, clientName, redirectUri: 'http://127.0.0.1/callback', fetch });
  const decision = await json(fetch, new URL('/oauth/mcp/decision', origin), {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ authorization: flow.authorization, decision: { _tag: 'pairing-code', access: 'read-only', code } }),
  }, 'approving with a pairing code (use a fresh code with orchestration:read)');
  const answer = answerIn(decision.redirectTo);
  if (!answer) throw new Error('approving with a pairing code: no authorization answer came back');
  return flow.finish(answer);
}

// Browser approval takes the redirect on this computer's loopback or reads its address from `input` when pasted.
async function signIn({ url, clientName, say, input = process.stdin, fetch = globalThis.fetch, waitMs = 600_000, pairingCode }) {
  if (pairingCode !== undefined) return approveWithCode({ url, clientName, fetch, pairingCode });
  const server = http.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const flow = await begin({ url, clientName, redirectUri: `http://127.0.0.1:${server.address().port}/callback`, fetch });
    const answer = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('nobody approved the sign-in in time')), waitMs);
      const done = (value) => { clearTimeout(timer); input.off?.('data', onInput); resolve(value); };
      server.on('request', (req, res) => {
        const found = answerIn(`http://127.0.0.1${req.url}`);
        res.writeHead(found ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(found ? (found.error ? 'rostr: the sign-in was not approved. You can close this page.\n' : 'rostr is signed in. You can close this page.\n') : 'not found\n');
        if (found) done(found);
      });
      let typed = '';
      const onInput = (chunk) => {
        typed += chunk;
        const lines = typed.split('\n');
        typed = lines.pop();
        for (const line of lines) { const found = answerIn(line); if (found) return done(found); }
        return undefined;
      };
      input.setEncoding?.('utf8');
      input.on?.('data', onInput);
      say(`Approve read-only access for rostr at this address, in a browser signed in to the environment (or with a pairing code from \`t3 auth pairing create\`):\n\n  ${flow.authorizeUrl}\n\nIf the browser is on another computer it ends on a page that cannot be reached: paste that page's address here and press Enter.`);
    });
    return await flow.finish(answer);
  } finally {
    input.pause?.();
    server.close();
    server.closeAllConnections?.();
  }
}

// The credential file: beside the node's config, readable by its owner only.
function writeCredential(file, credential) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(credential, null, 1)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // the mode above applies only when the file is created
}
// → the credential, or null when there is none (or it is not one).
function readCredential(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { const c = JSON.parse(text); return typeof c?.access_token === 'string' ? c : null; } catch { return null; }
}

module.exports = { discover, begin, answerIn, signIn, writeCredential, readCredential, SCOPE };
