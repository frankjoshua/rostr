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
  const carol = person('carol');
  assert.equal(codeOf(() => model.createSpace(carol.caller(), { slug: 'mine', name: 'M' })), 'forbidden');
});

test('grants: viewer on a space makes it visible; revoke hides it; only admins issue', () => {
  const { model, alice, person, space } = setup();
  const carol = person('carol');
  assert.deepEqual(model.listSpaces(carol.caller()).spaces, []);
  const { grant } = model.issueGrant(alice(), { subject_type: 'principal', subject: { principal: carol.id }, role: 'viewer', object_type: 'space', object: { space: 'personal' } });
  assert.deepEqual(grant.object, { space: space.personal });
  assert.deepEqual(model.listSpaces(carol.caller()).spaces.map((s) => s.slug), ['personal']);
  assert.equal(model.listGrants(alice(), 'space:personal').grants.length, 2);
  assert.equal(codeOf(() => model.listGrants(carol.caller(), 'space:personal')), 'forbidden');
  assert.equal(codeOf(() => model.issueGrant(carol.caller(), { subject_type: 'principal', subject: { principal: carol.id }, role: 'owner', object_type: 'space', object: { space: 'personal' } })), 'forbidden');
  assert.equal(codeOf(() => model.issueGrant(carol.caller(), { subject_type: 'principal', subject: { principal: carol.id }, role: 'owner', object_type: 'space', object: { space: 'work' } })), 'not_found');
  model.revokeGrant(alice(), grant.id);
  assert.deepEqual(model.listSpaces(carol.caller()).spaces, []);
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
  const carol = person('carol');
  assert.equal(codeOf(() => model.createToken(carol.caller(), { principal: alice().principal.id })), 'forbidden');
  const own = model.createToken(carol.caller(), {});
  assert.ok(as(own.token));
  const nodeId = addNode('carol-laptop', carol.id);
  assert.equal(model.createToken(carol.caller(), { principal: nodeId }).principal_id, nodeId);
  assert.equal(codeOf(() => model.createToken(alice(), { principal: nodeId })), 'forbidden');
  model.revokeToken(carol.caller(), own.id);
  assert.equal(as(own.token), null);
  assert.equal(codeOf(() => model.revokeToken(carol.caller(), own.id)), 'not_found');
});

test('token scope caps node ownership too: a viewer-scoped token cannot enrol, mint node tokens, grant on its nodes or revoke wider tokens', () => {
  const { model, alice, as } = setup();
  const { id: nodeId } = model.createNode(alice(), { name: 'workstation' });
  const full = alice().credential.id;
  const scoped = model.createToken(alice(), { scope: 'viewer' });
  const viewer = () => as(scoped.token);
  const self = alice().principal.id;
  assert.equal(codeOf(() => model.createNode(viewer(), { name: 'other' })), 'forbidden');
  assert.equal(codeOf(() => model.createToken(viewer(), { principal: nodeId, scope: 'viewer' })), 'forbidden');
  assert.equal(codeOf(() => model.issueGrant(viewer(), { subject_type: 'principal', subject: { principal: self }, role: 'owner', object_type: 'node', object: { node: nodeId } })), 'forbidden');
  assert.equal(codeOf(() => model.listGrants(viewer(), `node:${nodeId}`)), 'forbidden');
  assert.equal(codeOf(() => model.revokeToken(viewer(), full)), 'forbidden');
  assert.ok(alice());
  // What stays allowed: its own scope or lower, and ending itself.
  const lower = model.createToken(viewer(), { scope: 'viewer' });
  model.revokeToken(viewer(), lower.id);
  model.revokeToken(viewer(), scoped.id);
  assert.equal(viewer(), null);
  // An owner-scoped token keeps the owner's node powers.
  const owner = as(model.createToken(alice(), { scope: 'owner' }).token);
  assert.equal(model.createToken(owner, { principal: nodeId, scope: 'owner' }).principal_id, nodeId);
});

test('service tokens: a space owner mints one only for a service whose every grant they could issue themselves', () => {
  const { model, alice, person } = setup();
  const bob = person('bob', [{ role: 'owner', object_type: 'space', object: { space: 'personal' } }]);
  const { principal: deployer } = model.createPrincipal(alice(), { type: 'service', name: 'deployer' });
  model.issueGrant(alice(), { subject_type: 'principal', subject: { principal: deployer.id }, role: 'operator', object_type: 'space', object: { space: 'work' } });
  assert.equal(codeOf(() => model.createToken(bob.caller(), { principal: deployer.id })), 'forbidden');
  const { principal: bot, token } = model.createPrincipal(bob.caller(), { type: 'service', name: 'bobs-bot' });
  model.issueGrant(bob.caller(), { subject_type: 'principal', subject: { principal: bot.id }, role: 'viewer', object_type: 'space', object: { space: 'personal' } });
  assert.equal(model.createToken(bob.caller(), { principal: bot.id }).principal_id, bot.id);
  assert.equal(codeOf(() => model.revokeToken(bob.caller(), model.createToken(alice(), { principal: deployer.id }).id)), 'forbidden');
  model.revokeToken(bob.caller(), token.id);
});

test('the server owner revokes anyone\'s token; nobody else revokes a person\'s', () => {
  const { model, alice, person, as } = setup();
  const bob = person('bob', [{ role: 'owner', object_type: 'space', object: { space: 'work' } }]);
  const carol = person('carol');
  const leaked = model.createToken(carol.caller(), {});
  assert.equal(codeOf(() => model.revokeToken(bob.caller(), leaked.id)), 'forbidden');
  model.revokeToken(alice(), leaked.id);
  assert.equal(as(leaked.token), null);
});

test('wrong-typed grant and token fields are bad requests, and an expiry must be a time', () => {
  const { model, alice } = setup();
  const ok = { role: 'viewer', subject_type: 'principal', subject: { principal: alice().principal.id }, object_type: 'space', object: { space: 'work' } };
  for (const over of [{ subject: null }, { subject: { principal: {} } }, { object: null }, { object: { space: {} } },
    { object_type: 'agent', object: { agent: {} } }, { object_type: 'node', object: { node: true } }, { expires_at: 0 }, { expires_at: 'soon' }]) {
    assert.equal(codeOf(() => model.issueGrant(alice(), { ...ok, ...over })), 'bad_request', JSON.stringify(over));
  }
  assert.equal(codeOf(() => model.createToken(alice(), { principal: {} })), 'bad_request');
  assert.equal(codeOf(() => model.createToken(alice(), { principal: true })), 'bad_request');
});

test('grants on an object the caller cannot see answer like an unknown object', () => {
  const { model, alice, person } = setup();
  const carol = person('carol');
  assert.equal(codeOf(() => model.listGrants(carol.caller(), 'space:work')), 'not_found');
  assert.equal(codeOf(() => model.listGrants(carol.caller(), 'space:nope')), 'not_found');
  const { grant } = model.issueGrant(alice(), { subject_type: 'principal', subject: { principal: alice().principal.id }, role: 'viewer', object_type: 'space', object: { space: 'work' } });
  assert.equal(codeOf(() => model.revokeGrant(carol.caller(), grant.id)), 'not_found');
  model.issueGrant(alice(), { subject_type: 'principal', subject: { principal: carol.id }, role: 'viewer', object_type: 'space', object: { space: 'work' } });
  assert.equal(codeOf(() => model.listGrants(carol.caller(), 'space:work')), 'forbidden');
  assert.equal(codeOf(() => model.revokeGrant(carol.caller(), grant.id)), 'forbidden');
});

test('principals: only space owners create them; only the server owner gives one a tailscale login, once', () => {
  const { model, alice, person, space } = setup();
  const { principal, token } = model.createPrincipal(alice(), { type: 'person', name: 'carol', tailscale_login: 'carol@example.com' });
  assert.equal(principal.type, 'person');
  assert.match(token.token, /^rostr_/);
  assert.equal(codeOf(() => model.createPrincipal(alice(), { type: 'person', name: 'x', tailscale_login: 'carol@example.com' })), 'conflict');
  assert.equal(codeOf(() => model.createPrincipal(alice(), { type: 'service', name: 'x', tailscale_login: 'ci@example.com' })), 'invalid');
  assert.equal(codeOf(() => model.createPrincipal(alice(), { type: 'node', name: 'x' })), 'bad_request');
  const bob = person('bob');
  assert.equal(codeOf(() => model.createPrincipal(bob.caller(), { type: 'service', name: 'x' })), 'forbidden');
  const carol = person('carol', [{ role: 'owner', object_type: 'space', object: { space: space.work } }]);
  assert.equal(model.createPrincipal(carol.caller(), { type: 'person', name: 'dave' }).principal.name, 'dave');
  assert.equal(codeOf(() => model.createPrincipal(carol.caller(), { type: 'person', name: 'erin', tailscale_login: 'erin@example.com' })), 'forbidden');
});

test('tailscale link: server owner only, persons only, one login each, 409 when linked elsewhere, unlink frees it', () => {
  const { db, model, alice, person, space, boot } = setup();
  const bob = person('bob');
  const carol = person('carol', [{ role: 'owner', object_type: 'space', object: { space: space.work } }]);
  const link = (caller, id, login) => model.linkTailscale(caller, id, { login });
  assert.equal(codeOf(() => link(carol.caller(), bob.id, 'bob@example.com')), 'forbidden');        // a space owner, not the server owner
  assert.equal(codeOf(() => link(carol.caller(), carol.id, 'carol@example.com')), 'forbidden');    // not even for herself
  assert.equal(codeOf(() => link(bob.caller(), bob.id, 'bob@example.com')), 'forbidden');
  assert.equal(codeOf(() => link(alice(), 'nope', 'bob@example.com')), 'not_found');
  assert.equal(codeOf(() => link(alice(), bob.id, '')), 'bad_request');
  const svc = model.createPrincipal(alice(), { type: 'service', name: 'ci' }).principal;
  assert.equal(codeOf(() => link(alice(), svc.id, 'ci@example.com')), 'invalid');
  const linked = link(alice(), bob.id, 'bob@example.com').tailscale;
  assert.deepEqual([linked.principal_id, linked.login], [bob.id, 'bob@example.com']);
  assert.deepEqual(link(alice(), bob.id, 'bob@example.com').tailscale, linked);                     // same login again: no change
  assert.equal(model.me(bob.caller()).tailscale_login, 'bob@example.com');
  assert.equal(model.me(alice()).tailscale_login, null);
  assert.equal(codeOf(() => link(alice(), boot.principal_id, 'bob@example.com')), 'conflict');
  assert.equal(link(alice(), bob.id, 'robert@example.com').tailscale.login, 'robert@example.com'); // replaces bob's login
  assert.equal(link(alice(), boot.principal_id, 'bob@example.com').tailscale.principal_id, boot.principal_id);
  assert.equal(codeOf(() => model.unlinkTailscale(carol.caller(), bob.id)), 'forbidden');
  model.unlinkTailscale(alice(), bob.id);
  assert.equal(model.me(bob.caller()).tailscale_login, null);
  assert.equal(codeOf(() => model.unlinkTailscale(alice(), bob.id)), 'not_found');
  assert.equal(link(alice(), bob.id, 'robert@example.com').tailscale.principal_id, bob.id);         // a freed login links again
  const types = db.prepare("SELECT type, json_extract(data, '$.provider') provider FROM events WHERE type LIKE 'credential_%' ORDER BY seq").all()
    .filter((e) => e.provider === 'tailscale').map((e) => e.type);
  assert.deepEqual(types, ['credential_added', 'credential_revoked', 'credential_added', 'credential_added', 'credential_revoked', 'credential_added']);
});

test('me: principal, its Tailscale login, live credentials, principal grants', () => {
  const { model, alice } = setup();
  const out = model.me(alice());
  assert.equal(out.principal.name, 'alice');
  assert.equal(out.tailscale_login, null);
  assert.deepEqual(out.credentials.map((c) => c.provider), ['token']);
  assert.equal(out.grants.length, 2);
});

test('setSleepSettings with zero spaces requires server owner with manage scope (never vacuous every())', () => {
  const { openDb } = require('../db');
  const { createModel } = require('./index');
  const { resolvePrincipal } = require('../auth');
  const db = openDb(':memory:');
  const model = createModel(db);
  const boot = model.init({ owner: 'alice', spaces: [] });
  const as = (token) => resolvePrincipal({ headers: { authorization: `Bearer ${token}` } }, db);
  const viewer = as(model.createToken(as(boot.token), { scope: 'viewer' }).token);
  const operator = as(model.createToken(as(boot.token), { scope: 'operator' }).token);
  // Create a second person directly with a token and zero grants
  const other = model.tx(() => {
    const p = model.insertPrincipal('person', 'stranger', boot.principal_id);
    return model.insertToken(p.id, null, boot.principal_id);
  });
  assert.equal(codeOf(() => model.setSleepSettings(viewer, { sleep_after: '1h' })), 'forbidden');
  assert.equal(codeOf(() => model.setSleepSettings(as(other.token), { sleep_after: '1h' })), 'forbidden');
  assert.deepEqual(model.setSleepSettings(operator, { sleep_after: '1h' }), { sleep_after: '1h' });
  assert.deepEqual(model.setSleepSettings(as(boot.token), { sleep_after: null }), { sleep_after: null });
});
