const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, T0 } = require('./fixture');
const { resolvePrincipal } = require('./auth');

const req = (headers) => ({ headers, socket: {} });

test('bearer token resolves to its principal and subject; touches last_used_at', () => {
  const { db, boot } = setup();
  const who = resolvePrincipal(req({ authorization: `Bearer ${boot.token}` }), db, { clock: () => T0 });
  assert.equal(who.principal.id, boot.principal_id);
  assert.equal(who.principal.type, 'person');
  assert.equal(who.credential.provider, 'token');
  assert.equal(who.subject.principalId, boot.principal_id);
  assert.equal(who.subject.scope, null);
  assert.equal(who.subject.grants.length, 2);
  assert.equal(db.prepare('SELECT last_used_at FROM credentials').get().last_used_at, new Date(T0).toISOString());
});

test('unknown token, no header, disabled principal → null', () => {
  const { db, boot } = setup();
  assert.equal(resolvePrincipal(req({ authorization: 'Bearer rostr_nope' }), db), null);
  assert.equal(resolvePrincipal(req({}), db), null);
  db.prepare('UPDATE principals SET disabled_at = ?').run(new Date(T0).toISOString());
  assert.equal(resolvePrincipal(req({ authorization: `Bearer ${boot.token}` }), db), null);
});

test('tailscale header counts only on the Tailscale listener; claims refreshed for 24 h', () => {
  const { db, model, alice } = setup();
  const { principal } = model.createPrincipal(alice(), { type: 'person', name: 'laura', tailscale_login: 'laura@example.com' });
  const h = { 'tailscale-user-login': 'laura@example.com' };
  const opts = { tailscale: true, clock: () => T0 };
  const who = resolvePrincipal(req(h), db, opts);
  assert.equal(who.principal.id, principal.id);
  assert.equal(who.credential.provider, 'tailscale');
  assert.deepEqual(who.subject.credentials[0].claims, {
    values: { email: 'laura@example.com', domain: 'example.com' }, expires_at: new Date(T0 + 24 * 3600_000).toISOString(),
  });
  assert.equal(resolvePrincipal(req(h), db, { clock: () => T0 }), null); // the main listener ignores the header
  assert.equal(resolvePrincipal(req({ 'tailscale-user-login': 'stranger@x.com' }), db, opts), null);
});

test('a claim grant applies to a tailscale caller with a fresh claim', () => {
  const { db, model, alice, space } = setup();
  model.createSpace(alice(), { slug: 'club', name: 'Club', join_rules: { tailscale: { domain: 'example.com' } } });
  model.createPrincipal(alice(), { type: 'person', name: 'laura', tailscale_login: 'laura@example.com' });
  const clubId = model.listSpaces(alice()).spaces.find((s) => s.slug === 'club').id;
  model.issueGrant(alice(), { subject_type: 'claim', subject: { provider: 'tailscale', claim: 'domain', value: 'example.com' }, role: 'viewer', object_type: 'space', object: { space: clubId } });
  const who = resolvePrincipal(req({ 'tailscale-user-login': 'laura@example.com' }), db, { tailscale: true, clock: () => T0 });
  assert.equal(model.canDo(who, 'see', { space: clubId }), true);
  assert.equal(model.canDo(who, 'see', { space: space.personal }), false);
});

test('bearer wins over the tailscale header', () => {
  const { db, boot } = setup();
  const who = resolvePrincipal(req({ authorization: `Bearer ${boot.token}`, 'tailscale-user-login': 'x@y' }), db, { tailscale: true });
  assert.equal(who.credential.provider, 'token');
});
