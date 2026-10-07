'use strict';
const { hashToken, findCredential, touchCredential, subjectFor, tailscaleClaims } = require('./model/access');

// Bearer token first; the Tailscale-User-Login header only on the Tailscale listener (`tailscale`), which
// only `tailscale serve` on the server's host can reach: it sets the header and drops client-sent copies.
function resolvePrincipal(req, db, { tailscale = false, clock = Date.now } = {}) {
  const nowMs = clock();
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const login = req.headers['tailscale-user-login'];
  let cred = null;
  let claims;
  if (bearer) {
    cred = findCredential(db, 'token', hashToken(bearer[1]));
  } else if (tailscale && login) {
    cred = findCredential(db, 'tailscale', String(login));
    claims = tailscaleClaims(String(login), nowMs);
  }
  if (!cred || cred.revoked_at || cred.principal_disabled_at) return null;
  touchCredential(db, cred.id, new Date(nowMs).toISOString(), claims);
  return {
    principal: { id: cred.principal_id, type: cred.principal_type, name: cred.principal_name },
    credential: { id: cred.id, provider: cred.provider, scope: cred.scope },
    subject: subjectFor(db, cred.principal_id, cred.scope),
  };
}

module.exports = { resolvePrincipal };
