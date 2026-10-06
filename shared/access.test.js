const test = require('node:test');
const assert = require('node:assert/strict');
const { ROLE_VERBS, roleAllows, can } = require('./access');

const NOW = '2026-10-06T12:00:00.000Z';
const PAST = '2026-10-01T00:00:00.000Z';
const FUTURE = '2026-11-01T00:00:00.000Z';
const ME = 'pr-alice';
const SPACE = 'sp-work';
const OTHER_SPACE = 'sp-personal';
const NODE = 'nd-office';
const OTHER_NODE = 'nd-laptop';
const CIO = { id: 'ag-cio', space_id: SPACE, node_id: NODE, tags: ['marketing'] };
const OPS = { id: 'ag-ops', space_id: SPACE, node_id: OTHER_NODE, tags: [] };
const PA = { id: 'ag-pa', space_id: OTHER_SPACE, node_id: NODE, tags: ['marketing'] };

const VERBS = ['see', 'contact', 'manage', 'admin'];
const EXPECT = {
  viewer: [true, false, false, false],
  member: [true, true, false, false],
  operator: [true, true, true, false],
  owner: [true, true, true, true],
};

const grant = (o = {}) => ({
  id: 'gr-1', subject_type: 'principal', subject: { principal: ME }, role: 'viewer',
  object_type: 'space', object: { space: SPACE }, expires_at: null, revoked_at: null, ...o,
});
const who = (grants, o = {}) => ({ principalId: ME, credentials: [], grants, scope: null, ...o });
const sees = (subject, target) => can(subject, 'see', target, NOW);
const agentT = (a) => ({ agent: a });

test('roleAllows: every role × verb', () => {
  assert.deepEqual(Object.keys(ROLE_VERBS).sort(), Object.keys(EXPECT).sort());
  for (const [role, row] of Object.entries(EXPECT)) {
    VERBS.forEach((verb, i) => assert.equal(roleAllows(role, verb), row[i], `${role} ${verb}`));
  }
  assert.equal(roleAllows('superuser', 'see'), false);
  assert.equal(roleAllows('owner', 'delete'), false);
  assert.equal(roleAllows('toString', 'see'), false);
});

test('can: every role × verb through a space grant on the agent', () => {
  for (const [role, row] of Object.entries(EXPECT)) {
    const s = who([grant({ role })]);
    VERBS.forEach((verb, i) => assert.equal(can(s, verb, agentT(CIO), NOW), row[i], `${role} ${verb}`));
  }
});

test('space grant: agents in that space only', () => {
  const s = who([grant()]);
  assert.equal(sees(s, agentT(CIO)), true);
  assert.equal(sees(s, agentT(OPS)), true);
  assert.equal(sees(s, agentT(PA)), false);
});

test('agent grant: that agent only', () => {
  const s = who([grant({ object_type: 'agent', object: { agent: 'ag-cio' } })]);
  assert.equal(sees(s, agentT(CIO)), true);
  assert.equal(sees(s, agentT(OPS)), false);
});

test('tag grant: agents carrying the tag within that space only', () => {
  const s = who([grant({ object_type: 'tag', object: { space: SPACE, tag: 'marketing' } })]);
  assert.equal(sees(s, agentT(CIO)), true);
  assert.equal(sees(s, agentT(OPS)), false, 'no tag');
  assert.equal(sees(s, agentT(PA)), false, 'tag, but another space');
  assert.equal(sees(s, agentT({ ...CIO, tags: undefined })), false, 'no tags field');
});

test('node grant: agents on that node only', () => {
  const s = who([grant({ object_type: 'node', object: { node: NODE } })]);
  assert.equal(sees(s, agentT(CIO)), true);
  assert.equal(sees(s, agentT(PA)), true);
  assert.equal(sees(s, agentT(OPS)), false);
});

test('space target: matches grants on that space only', () => {
  assert.equal(sees(who([grant()]), { space: SPACE }), true);
  assert.equal(sees(who([grant()]), { space: OTHER_SPACE }), false);
  assert.equal(sees(who([grant({ object_type: 'agent', object: { agent: 'ag-cio' } })]), { space: SPACE }), false);
  assert.equal(sees(who([grant({ object_type: 'tag', object: { space: SPACE, tag: 'marketing' } })]), { space: SPACE }), false);
  assert.equal(sees(who([grant({ object_type: 'node', object: { node: NODE } })]), { space: SPACE }), false);
});

test('node target: matches node grants only', () => {
  const nodeGrant = grant({ role: 'operator', object_type: 'node', object: { node: NODE } });
  assert.equal(can(who([nodeGrant]), 'manage', { node: NODE }, NOW), true);
  assert.equal(can(who([nodeGrant]), 'manage', { node: OTHER_NODE }, NOW), false);
  assert.equal(can(who([grant({ role: 'owner' })]), 'manage', { node: NODE }, NOW), false);
});

test('principal grant for someone else does not match', () => {
  assert.equal(sees(who([grant({ subject: { principal: 'pr-laura' } })]), agentT(CIO)), false);
});

test('claim grant: single-valued claim must equal the value', () => {
  const g = grant({ subject_type: 'claim', subject: { provider: 'google-workspace', claim: 'domain', value: 'example.org' } });
  const cred = (o = {}) => ({ provider: 'google-workspace', claims: { values: { email: 'a@example.org', domain: 'example.org', groups: [] }, expires_at: FUTURE }, revoked_at: null, ...o });
  assert.equal(sees(who([g], { credentials: [cred()] }), agentT(CIO)), true);
  assert.equal(sees(who([g], { credentials: [cred({ claims: { values: { domain: 'other.com' }, expires_at: FUTURE } })] }), agentT(CIO)), false, 'other value');
  assert.equal(sees(who([g], { credentials: [cred({ provider: 'nostr' })] }), agentT(CIO)), false, 'other provider');
  assert.equal(sees(who([g]), agentT(CIO)), false, 'no credentials');
});

test('claim grant: array claim (groups) must contain the value', () => {
  const g = grant({ subject_type: 'claim', subject: { provider: 'google-workspace', claim: 'groups', value: 'robotics' } });
  const withGroups = (groups) => who([g], { credentials: [{ provider: 'google-workspace', claims: { values: { groups }, expires_at: FUTURE }, revoked_at: null }] });
  assert.equal(sees(withGroups(['staff', 'robotics']), agentT(CIO)), true);
  assert.equal(sees(withGroups(['staff']), agentT(CIO)), false);
  assert.equal(sees(withGroups([]), agentT(CIO)), false);
});

test('claim grant: stale claims, missing claims and revoked credentials do not match', () => {
  const g = grant({ subject_type: 'claim', subject: { provider: 'google-workspace', claim: 'domain', value: 'example.org' } });
  const values = { domain: 'example.org' };
  const one = (c) => who([g], { credentials: [{ provider: 'google-workspace', revoked_at: null, ...c }] });
  assert.equal(sees(one({ claims: { values, expires_at: PAST } }), agentT(CIO)), false, 'claims expired');
  assert.equal(sees(one({ claims: { values, expires_at: NOW } }), agentT(CIO)), false, 'claims expire exactly now');
  assert.equal(sees(one({ claims: { values } }), agentT(CIO)), false, 'claims without expiry are never fresh');
  assert.equal(sees(one({ claims: null }), agentT(CIO)), false, 'no claims');
  assert.equal(sees(one({ claims: { values, expires_at: FUTURE }, revoked_at: PAST }), agentT(CIO)), false, 'credential revoked');
});

test('revoked and expired grants never match; future expiry does', () => {
  assert.equal(sees(who([grant({ revoked_at: PAST })]), agentT(CIO)), false);
  assert.equal(sees(who([grant({ expires_at: PAST })]), agentT(CIO)), false);
  assert.equal(sees(who([grant({ expires_at: NOW })]), agentT(CIO)), false);
  assert.equal(sees(who([grant({ expires_at: FUTURE })]), agentT(CIO)), true);
});

test('token scope caps the role', () => {
  const verbs = (role, scope) => VERBS.filter((v) => can(who([grant({ role })], { scope }), v, agentT(CIO), NOW));
  assert.deepEqual(verbs('owner', 'member'), ['see', 'contact']);
  assert.deepEqual(verbs('member', 'viewer'), ['see']);
  assert.deepEqual(verbs('viewer', 'owner'), ['see'], 'scope never raises a role');
  assert.deepEqual(verbs('operator', null), ['see', 'contact', 'manage']);
});

test('any matching grant suffices', () => {
  const s = who([grant({ role: 'viewer' }), grant({ id: 'gr-2', role: 'operator', object_type: 'agent', object: { agent: 'ag-cio' } })]);
  assert.equal(can(s, 'manage', agentT(CIO), NOW), true);
  assert.equal(can(s, 'manage', agentT(OPS), NOW), false);
  assert.equal(can(s, 'see', agentT(OPS), NOW), true);
});

test('no grants, unknown grant role, unknown target → false', () => {
  assert.equal(sees(who([]), agentT(CIO)), false);
  assert.equal(sees(who([grant({ role: 'superuser' })]), agentT(CIO)), false);
  assert.equal(sees(who([grant()]), {}), false);
});
