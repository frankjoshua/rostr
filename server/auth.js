'use strict';
const { hashToken, findCredential, touchCredential, subjectFor, tailscaleClaims } = require('./model/access');

const remoteAddress = (req) => String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');

// Bearer token first; the Tailscale-User-Login header only when the request comes from
// the configured `tailscale serve` proxy address.
function resolvePrincipal(req, db, { trustedProxy = null, clock = Date.now } = {}) {
  const nowMs = clock();
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const login = req.headers['tailscale-user-login'];
  let cred = null;
  let claims;
  if (bearer) {
    cred = findCredential(db, 'token', hashToken(bearer[1]));
  } else if (trustedProxy && login && remoteAddress(req) === trustedProxy) {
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
