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

test('last_used_at is written at most once a minute, not on every request', () => {
  const { db, boot } = setup();
  const at = (ms) => resolvePrincipal(req({ authorization: `Bearer ${boot.token}` }), db, { clock: () => T0 + ms });
  const used = () => db.prepare("SELECT last_used_at FROM credentials WHERE provider = 'token'").get().last_used_at;
  at(0); at(59_000);
  assert.equal(used(), new Date(T0).toISOString());
  assert.ok(at(60_000));
  assert.equal(used(), new Date(T0 + 60_000).toISOString());
});

test('unknown token, no header, disabled principal → null', () => {
  const { db, boot } = setup();
  assert.equal(resolvePrincipal(req({ authorization: 'Bearer rostr_nope' }), db), null);
  assert.equal(resolvePrincipal(req({}), db), null);
  db.prepare('UPDATE principals SET disabled_at = ?').run(new Date(T0).toISOString());
  assert.equal(resolvePrincipal(req({ authorization: `Bearer ${boot.token}` }), db), null);
});

const TS = 'workstation.tail1234.ts.net';

test('tailscale header counts only on the Tailscale listener; claims refreshed for 24 h', () => {
  const { db, model, alice } = setup();
  const { principal } = model.createPrincipal(alice(), { type: 'person', name: 'carol', tailscale_login: 'Carol@Example.com' });
  const h = { host: TS, 'tailscale-user-login': 'Carol@Example.com' };
  const opts = { tailscale: true, clock: () => T0 };
  const who = resolvePrincipal(req(h), db, opts);
  assert.equal(who.principal.id, principal.id);
  assert.equal(who.credential.provider, 'tailscale');
  assert.deepEqual(who.subject.credentials[0].claims, {
    values: { email: 'Carol@Example.com', domain: 'Example.com' }, expires_at: new Date(T0 + 24 * 3600_000).toISOString(),
  });
  assert.equal(resolvePrincipal(req({ ...h, 'tailscale-user-login': 'carol@example.com' }), db, opts), null);
  assert.equal(resolvePrincipal(req(h), db, { clock: () => T0 }), null); // the main listener ignores the header
  assert.equal(resolvePrincipal(req({ host: TS, 'tailscale-user-login': 'stranger@x.com' }), db, opts), null);
});

test('the Tailscale listener identifies only under a .ts.net or loopback Host: a page that rebound its own name to it gets nothing', () => {
  const { db, model, alice } = setup();
  model.createPrincipal(alice(), { type: 'person', name: 'carol', tailscale_login: 'carol@example.com' });
  const as = (host) => resolvePrincipal(req({ host, 'tailscale-user-login': 'carol@example.com' }), db, { tailscale: true, clock: () => T0 });
  for (const host of [TS, `${TS}:8443`, '127.0.0.1:8788', 'localhost:8788', '[::1]:8788']) assert.ok(as(host), host);
  for (const host of ['evil.example.net:8788', 'ts.net.evil.example.net', 'evilts.net', undefined]) assert.equal(as(host), null, String(host));
});

test('a claim grant applies to a tailscale caller with a fresh claim', () => {
  const { db, model, alice, space } = setup();
  model.createSpace(alice(), { slug: 'club', name: 'Club', join_rules: { tailscale: { domain: 'example.com' } } });
  model.createPrincipal(alice(), { type: 'person', name: 'carol', tailscale_login: 'carol@example.com' });
  const clubId = model.listSpaces(alice()).spaces.find((s) => s.slug === 'club').id;
  model.issueGrant(alice(), { subject_type: 'claim', subject: { provider: 'tailscale', claim: 'domain', value: 'example.com' }, role: 'viewer', object_type: 'space', object: { space: clubId } });
  const who = resolvePrincipal(req({ host: TS, 'tailscale-user-login': 'carol@example.com' }), db, { tailscale: true, clock: () => T0 });
  assert.equal(model.canDo(who, 'see', { space: clubId }), true);
  assert.equal(model.canDo(who, 'see', { space: space.personal }), false);
});

test('existing mixed-case logins and claim grants keep their exact identity after an upgrade', () => {
  const { db, model, alice } = setup();
  const { principal } = model.createPrincipal(alice(), { type: 'person', name: 'carol' });
  // Bypass the linker to reproduce a credential stored by the previous release.
  db.prepare("INSERT INTO credentials (id, principal_id, provider, subject, created_at) VALUES ('legacy', ?, 'tailscale', 'Carol@Example.net', ?)")
    .run(principal.id, new Date(T0).toISOString());
  const { space } = model.createSpace(alice(), { slug: 'club', name: 'Club', join_rules: { tailscale: { domain: 'Example.net' } } });
  model.issueGrant(alice(), { subject_type: 'claim', subject: { provider: 'tailscale', claim: 'domain', value: 'Example.net' },
    role: 'viewer', object_type: 'space', object: { space: space.id } });
  const who = resolvePrincipal(req({ host: TS, 'tailscale-user-login': 'Carol@Example.net' }), db, { tailscale: true, clock: () => T0 });
  assert.equal(who.principal.id, principal.id);
  assert.equal(model.canDo(who, 'see', { space: space.id }), true);
});

test('bearer wins over the tailscale header', () => {
  const { db, boot } = setup();
  const who = resolvePrincipal(req({ host: TS, authorization: `Bearer ${boot.token}`, 'tailscale-user-login': 'x@y' }), db, { tailscale: true });
  assert.equal(who.credential.provider, 'token');
});
