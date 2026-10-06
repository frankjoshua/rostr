'use strict';
// Shared setup for server tests (not a test file: node --test only runs *.test.js here).
const { openDb } = require('./db');
const { createModel } = require('./model');
const { resolvePrincipal } = require('./auth');

const T0 = Date.parse('2026-10-06T12:00:00Z');

function setup() {
  const clock = { ms: T0 };
  const db = openDb(':memory:');
  const model = createModel(db, { clock: () => clock.ms });
  const boot = model.init({ owner: 'alice', spaces: [{ slug: 'personal', name: 'Personal' }, { slug: 'work', name: 'Work' }] });
  // Re-resolve after grant changes: the subject is a snapshot taken at auth time.
  const as = (token) => resolvePrincipal({ headers: { authorization: `Bearer ${token}` }, socket: {} }, db, { clock: () => clock.ms });
  const alice = () => as(boot.token);
  function person(name, grants = []) {
    const owner = alice();
    const { principal, token: { token } } = model.createPrincipal(owner, { type: 'person', name });
    for (const g of grants) model.issueGrant(owner, { subject_type: 'principal', subject: { principal: principal.id }, ...g });
    return { id: principal.id, token, caller: () => as(token) };
  }
  // Test-only; real enrolment is model.createNode.
  function addNode(name, ownerId = boot.principal_id, sshTarget = null) {
    return model.tx(() => {
      const p = model.insertPrincipal('node', name, ownerId);
      db.prepare('INSERT INTO nodes (id, name, owner_id, ssh_target) VALUES (?,?,?,?)').run(p.id, name, ownerId, sshTarget);
      return p.id;
    });
  }
  return { clock, db, model, boot, as, alice, person, addNode, space: boot.spaces };
}

module.exports = { setup, T0 };
