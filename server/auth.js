'use strict';
const { hashToken, findCredential, touchCredential, subjectFor, tailscaleClaims } = require('./model/access');

// last_used_at (and a Tailscale login's claims) are refreshed at most this often: a polling page must not turn
// every read into a database write.
const TOUCH_MS = 60_000;

// The Tailscale listener sits on loopback, where a web page in a browser on the same computer could reach it by
// rebinding its own name to 127.0.0.1 and then send any login. `tailscale serve` arrives under the computer's
// .ts.net name and a local caller under a loopback one; a rebound page arrives under its own.
const TAILSCALE_HOST = /^(?:(?:[a-z0-9-]+\.)+ts\.net|localhost|127\.0\.0\.1|\[::1\])$/i;
const hostname = (req) => String(req.headers.host || '').replace(/:\d+$/, '');

// Bearer token first; the Tailscale-User-Login header only on the Tailscale listener (`tailscale`), which
// only `tailscale serve` on the server's host can reach: it sets the header and drops client-sent copies.
function resolvePrincipal(req, db, { tailscale = false, clock = Date.now } = {}) {
  const nowMs = clock();
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const login = String(req.headers['tailscale-user-login'] || '');
  let cred = null;
  let claims;
  if (bearer) {
    cred = findCredential(db, 'token', hashToken(bearer[1]));
  } else if (tailscale && login && TAILSCALE_HOST.test(hostname(req))) {
    cred = findCredential(db, 'tailscale', login);
    claims = tailscaleClaims(login, nowMs);
  }
  if (!cred || cred.revoked_at || cred.principal_disabled_at) return null;
  if (!cred.last_used_at || nowMs - Date.parse(cred.last_used_at) >= TOUCH_MS) touchCredential(db, cred.id, new Date(nowMs).toISOString(), claims);
  return {
    principal: { id: cred.principal_id, type: cred.principal_type, name: cred.principal_name },
    credential: { id: cred.id, provider: cred.provider, scope: cred.scope },
    subject: subjectFor(db, cred.principal_id, cred.scope),
  };
}

module.exports = { resolvePrincipal };
