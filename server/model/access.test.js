const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../fixture');
const { base32 } = require('./access');

const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };

test('base32 is RFC 4648 lower case without padding', () => {
  assert.equal(base32(Buffer.from('foobar')), 'mzxw6ytboi');
});

test('init: owner principal, rostr_ token stored as sha256, spaces with owner grants', () => {
  const { db, boot } = setup();
  assert.match(boot.token, /^rostr_[a-z2-7]{52}$/);
  assert.deepEqual(Object.keys(boot.spaces), ['personal', 'work']);
  const cred = db.prepare('SELECT * FROM credentials').get();
  assert.equal(cred.principal_id, boot.principal_id);
  assert.match(cred.subject, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM credentials').all()).includes(boot.token));
  const grants = db.prepare('SELECT role, object FROM grants ORDER BY object').all();
  assert.deepEqual(grants.map((g) => g.role), ['owner', 'owner']);
  const types = db.prepare('SELECT type FROM events ORDER BY seq').all().map((e) => e.type);
  assert.deepEqual(types, ['principal_created', 'credential_added', 'grant_issued', 'grant_issued']);
});

test('init twice fails with already initialised', () => {
  const { model } = setup();
  assert.throws(() => model.init({ owner: 'x', spaces: [] }), /already initialised/);
});

test('spaces: server owner creates; others cannot; duplicate slug 409; bad slug 400', () => {
  const { model, alice, person } = setup();
  const { space } = model.createSpace(alice(), { slug: 'robotics', name: 'Robotics' });
  assert.equal(space.slug, 'robotics');
  assert.ok(model.listSpaces(alice()).spaces.some((s) => s.id === space.id));
  assert.equal(codeOf(() => model.createSpace(alice(), { slug: 'robotics', name: 'R' })), 'conflict');
  assert.equal(codeOf(() => model.createSpace(alice(), { slug: 'Bad Slug', name: 'R' })), 'bad_request');
  const laura = person('laura');
  assert.equal(codeOf(() => model.createSpace(laura.caller(), { slug: 'mine', name: 'M' })), 'forbidden');
});

test('grants: viewer on a space makes it visible; revoke hides it; only admins issue', () => {
  const { model, alice, person, space } = setup();
  const laura = person('laura');
  assert.deepEqual(model.listSpaces(laura.caller()).spaces, []);
  const { grant } = model.issueGrant(alice(), { subject_type: 'principal', subject: { principal: laura.id }, role: 'viewer', object_type: 'space', object: { space: 'personal' } });
  assert.deepEqual(grant.object, { space: space.personal });
  assert.deepEqual(model.listSpaces(laura.caller()).spaces.map((s) => s.slug), ['personal']);
  assert.equal(model.listGrants(alice(), 'space:personal').grants.length, 2);
  assert.equal(codeOf(() => model.listGrants(laura.caller(), 'space:personal')), 'forbidden');
  assert.equal(codeOf(() => model.issueGrant(laura.caller(), { subject_type: 'principal', subject: { principal: laura.id }, role: 'owner', object_type: 'space', object: { space: 'work' } })), 'forbidden');
  model.revokeGrant(alice(), grant.id);
  assert.deepEqual(model.listSpaces(laura.caller()).spaces, []);
  assert.equal(codeOf(() => model.revokeGrant(alice(), grant.id)), 'not_found');
});

test('claim grants need the space join_rules to admit the claim', () => {
  const { model, alice } = setup();
  const body = (space) => ({ subject_type: 'claim', subject: { provider: 'tailscale', claim: 'domain', value: 'example.com' }, role: 'viewer', object_type: 'space', object: { space } });
  assert.equal(codeOf(() => model.issueGrant(alice(), body('personal'))), 'invalid');
  model.createSpace(alice(), { slug: 'club', name: 'Club', join_rules: { tailscale: { domain: ['example.com'] } } });
  assert.equal(model.issueGrant(alice(), body('club')).grant.subject.value, 'example.com');
});

test('tokens: service token with member scope; scope caps what it can do; scoped token cannot mint wider tokens', () => {
  const { model, alice, as, space } = setup();
  const { principal } = model.createPrincipal(alice(), { type: 'service', name: 'sender', scope: 'member' });
  model.issueGrant(alice(), { subject_type: 'principal', subject: { principal: principal.id }, role: 'owner', object_type: 'space', object: { space: 'personal' } });
  const tok = model.createToken(alice(), { principal: principal.id, scope: 'member' });
  assert.equal(tok.scope, 'member');
  const svc = as(tok.token);
  assert.equal(model.canDo(svc, 'contact', { space: space.personal }), true);
  assert.equal(model.canDo(svc, 'manage', { space: space.personal }), false);
  assert.equal(codeOf(() => model.createToken(svc, {})), 'forbidden');
  assert.equal(model.createToken(svc, { scope: 'viewer' }).scope, 'viewer');
});

test('tokens: only for yourself, your nodes, or service principals as a space owner; revoke ends auth', () => {
  const { model, alice, person, as, addNode } = setup();
  const laura = person('laura');
  assert.equal(codeOf(() => model.createToken(laura.caller(), { principal: alice().principal.id })), 'forbidden');
  const own = model.createToken(laura.caller(), {});
  assert.ok(as(own.token));
  const nodeId = addNode('laura-laptop', laura.id);
  assert.equal(model.createToken(laura.caller(), { principal: nodeId }).principal_id, nodeId);
  assert.equal(codeOf(() => model.createToken(alice(), { principal: nodeId })), 'forbidden');
  model.revokeToken(laura.caller(), own.id);
  assert.equal(as(own.token), null);
  assert.equal(codeOf(() => model.revokeToken(laura.caller(), own.id)), 'not_found');
});

test('principals: only space owners create them; tailscale login is linked once', () => {
  const { model, alice, person } = setup();
  const { principal, token } = model.createPrincipal(alice(), { type: 'person', name: 'laura', tailscale_login: 'laura@example.com' });
  assert.equal(principal.type, 'person');
  assert.match(token.token, /^rostr_/);
  assert.equal(codeOf(() => model.createPrincipal(alice(), { type: 'person', name: 'x', tailscale_login: 'laura@example.com' })), 'conflict');
  assert.equal(codeOf(() => model.createPrincipal(alice(), { type: 'node', name: 'x' })), 'bad_request');
  const bob = person('bob');
  assert.equal(codeOf(() => model.createPrincipal(bob.caller(), { type: 'service', name: 'x' })), 'forbidden');
});

test('me: principal, live credentials, principal grants', () => {
  const { model, alice } = setup();
  const out = model.me(alice());
  assert.equal(out.principal.name, 'alice');
  assert.deepEqual(out.credentials.map((c) => c.provider), ['token']);
  assert.equal(out.grants.length, 2);
});
