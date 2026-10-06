'use strict';
// The one access check (spec §5). Pure: the caller loads the subject's credentials and grants.
const ROLE_VERBS = {
  viewer: ['see'],
  member: ['see', 'contact'],
  operator: ['see', 'contact', 'manage'],
  owner: ['see', 'contact', 'manage', 'admin'],
};

const roleAllows = (role, verb) => Object.prototype.hasOwnProperty.call(ROLE_VERBS, role) && ROLE_VERBS[role].includes(verb);
const after = (t, now) => Date.parse(t) > Date.parse(now);

// subject: { principalId, credentials: [{provider, claims, revoked_at}], grants: [parsed grant rows], scope }
// target:  { agent: {id, space_id, node_id, tags} } | { space: spaceId } | { node: nodeId }
function can(subject, verb, target, now) {
  if (subject.scope != null && !roleAllows(subject.scope, verb)) return false;
  return subject.grants.some((g) => roleAllows(g.role, verb) && isLive(g, now)
    && subjectMatches(g, subject, now) && objectMatches(g, target));
}

const isLive = (g, now) => !g.revoked_at && (!g.expires_at || after(g.expires_at, now));

function subjectMatches(g, subject, now) {
  if (g.subject_type === 'principal') return g.subject.principal === subject.principalId;
  if (g.subject_type !== 'claim') return false;
  const { provider, claim, value } = g.subject;
  return subject.credentials.some((c) => !c.revoked_at && c.provider === provider
    && c.claims != null && c.claims.expires_at != null && after(c.claims.expires_at, now)
    && claimHas(c.claims.values?.[claim], value));
}

// Single-valued claims (email, domain) compare equal; multi-valued ones (groups) contain the value.
const claimHas = (held, value) => (Array.isArray(held) ? held.includes(value) : held === value);

function objectMatches(g, target) {
  const o = g.object;
  if (target.agent) {
    const a = target.agent;
    switch (g.object_type) {
      case 'space': return o.space === a.space_id;
      case 'agent': return o.agent === a.id;
      case 'tag': return o.space === a.space_id && (a.tags || []).includes(o.tag);
      case 'node': return o.node === a.node_id;
      default: return false;
    }
  }
  if (target.space) return g.object_type === 'space' && o.space === target.space;
  if (target.node) return g.object_type === 'node' && o.node === target.node;
  return false;
}

module.exports = { ROLE_VERBS, roleAllows, can };
