const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, T0 } = require('../fixture');
const { openDb } = require('../db');
const { createModel } = require('./index');

const at = (ms) => new Date(T0 + ms).toISOString();
const week = (o = {}) => ({ id: 'w:7d', label: '7 days', tier: null, used_percent: 40, duration_ms: 604_800_000, resets_at: at(3600_000), ...o });
const account = (o = {}) => ({ id: 'a1', provider: 'anthropic', label: 'j…@example.com', plan: 'pro', state: 'ok', observed_at: at(-60_000), resets_available: 1, windows: [week()], ...o });

function world() {
  const w = setup();
  w.office = w.addNode('workstation');
  w.laptop = w.addNode('laptop');
  w.report = (node, limits, o = {}) => w.model.applyReport(node, { instances: [], ...(limits !== undefined && { limits }), ...o });
  w.seen = (caller = w.alice()) => w.model.listLimits(caller).accounts;
  return w;
}

test('stored as reported; a report without the key keeps it, an empty list clears it', () => {
  const w = world();
  assert.deepEqual(w.seen(), []);
  w.report(w.office, [account()]);
  const expected = [{ ...account(), nodes: [{ id: w.office, name: 'workstation' }] }];
  assert.deepEqual(w.seen(), expected);
  w.report(w.office);
  assert.deepEqual(w.seen(), expected);
  w.report(w.office, { not: 'a list' });
  assert.deepEqual(w.seen(), expected);
  w.report(w.office, []);
  assert.deepEqual(w.seen(), []);
});

test('survives a restart of the server, and a database from before limits gains the column', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-limits-')), 'r.db');
  const open = () => { const db = openDb(file); return { db, model: createModel(db, { clock: () => T0 }) }; };
  let s = open();
  s.db.exec('ALTER TABLE nodes DROP COLUMN limits');
  const boot = s.model.init({ owner: 'alice', spaces: [{ slug: 'work', name: 'Work' }] });
  s.db.close();
  s = open();
  const caller = { principal: { id: boot.principal_id, type: 'person' }, subject: { principal: boot.principal_id, grants: [], scope: null } };
  const node = s.model.createNode(caller, { name: 'workstation' }).id;
  s.model.applyReport(node, { limits: [account()] });
  s.db.close();
  s = open();
  assert.deepEqual(s.model.listLimits(caller).accounts.map((a) => a.id), ['a1']);
  s.db.close();
});

test('a malformed report never fails: bad accounts and windows are dropped, texts cut, counts capped', () => {
  const w = world();
  w.report(w.office, [null, 7, {}, account({ id: '' }), account({ id: 'x'.repeat(129) }), account({ provider: 3 }), account({ state: 'fine' }), account({ observed_at: 'yesterday' }),
    account({ id: 'cut', label: `a\n${'b'.repeat(200)}`, plan: 5, resets_available: -1, extra: 'dropped', observed_at: at(3600_000),
      windows: [null, {}, week({ id: 4 }), week({ used_percent: -1 }), week({ used_percent: '4' }), week({ used_percent: 130.5, label: null, tier: {}, duration_ms: 1.5, resets_at: 'soon', extra: 1 })] }),
    account({ id: 'cut', plan: 'a second time' }), account({ id: 'out', state: 'signed_out' }), account({ id: 'odd', windows: 'x' })]);
  const byId = Object.fromEntries(w.seen().map((a) => [a.id, a]));
  assert.deepEqual(Object.keys(byId).sort(), ['cut', 'odd', 'out']);
  assert.deepEqual(byId.cut, { id: 'cut', provider: 'anthropic', label: `a ${'b'.repeat(126)}`, plan: null, state: 'ok', observed_at: at(0), resets_available: null,
    windows: [{ id: 'w:7d', label: 'w:7d', tier: null, used_percent: 130.5, duration_ms: null, resets_at: null }], nodes: [{ id: w.office, name: 'workstation' }] });
  assert.deepEqual([byId.out.windows, byId.odd.windows], [[], []]);
  w.report(w.office, Array.from({ length: 100 }, (_, i) => account({ id: `a${i}`, windows: Array.from({ length: 50 }, (_, n) => week({ id: `w${n}` })) })));
  assert.deepEqual([w.seen().length, w.seen()[0].windows.length], [64, 32]);
});

test('an account on several computers is one entry: figures first, then the newest; nodes and accounts in order', () => {
  const w = world();
  const one = () => w.seen().map((a) => [a.state, a.plan, a.nodes.map((n) => n.name)]);
  const both = ['laptop', 'workstation'];
  w.report(w.office, [account({ plan: 'older' })]);
  w.report(w.laptop, [account({ plan: 'newer', observed_at: at(-1000) })]);
  assert.deepEqual(one(), [['ok', 'newer', both]]);
  w.report(w.office, [account({ plan: 'newest', observed_at: at(-10) })]);
  assert.deepEqual(one(), [['ok', 'newest', both]]);
  w.report(w.office, [account({ state: 'signed_out', plan: null, observed_at: at(0) })]);
  assert.deepEqual(one(), [['ok', 'newer', both]]);
  w.report(w.laptop, [account({ state: 'unavailable', plan: 'x', observed_at: at(-10) })]);
  assert.deepEqual(one(), [['signed_out', 'x', both]]);
  w.report(w.office, [account({ id: '3', provider: 'openai-codex' }), account({ id: '2', label: 'k…@example.com' }), account({ id: '9' }), account({ id: '1' })]);
  w.report(w.laptop, []);
  assert.deepEqual(w.seen().map((a) => a.id), ['1', '9', '2', '3']);
});

test('seen by the node owner and holders of a grant on the node, each only for their nodes; seeing an agent there is not enough', () => {
  const w = world();
  const cio = w.model.createAgent(w.alice(), { space: 'work', name: 'cio', kind: 'omp', node: w.office, profile: 'omp', cwd: '/a' }).agent;
  const nodeViewer = w.person('nv', [{ role: 'viewer', object_type: 'node', object: { node: w.laptop } }]);
  const agentViewer = w.person('av', [{ role: 'viewer', object_type: 'agent', object: { agent: cio.id } }]);
  const spaceOperator = w.person('so', [{ role: 'operator', object_type: 'space', object: { space: 'work' } }]);
  const bob = w.person('bob');
  const bobs = w.addNode('bobs', bob.id);
  w.report(w.office, [account({ plan: 'office', observed_at: at(-10) }), account({ id: 'office-only' })]);
  w.report(w.laptop, [account({ plan: 'laptop' })]);
  w.report(bobs, [account({ id: 'bobs-own' })]);
  const seen = (p) => w.seen(p.caller()).map((a) => [a.id, a.plan, a.nodes.map((n) => n.name)]);
  assert.deepEqual(w.seen().map((a) => [a.id, a.nodes.length]), [['a1', 2], ['office-only', 1]]);
  assert.deepEqual(seen(nodeViewer), [['a1', 'laptop', ['laptop']]]); // neither the other node's name nor its newer figures
  assert.equal(w.model.listNodes(agentViewer.caller()).nodes.length, 1);
  assert.deepEqual([seen(agentViewer), seen(spaceOperator)], [[], []]);
  assert.deepEqual(seen(bob), [['bobs-own', 'pro', ['bobs']]]);
});

test('an account two computers report: a plan or saved resets the shown one does not tell come from the other', () => {
  const w = world();
  w.report(w.office, [account({ plan: 'Max', resets_available: 2, observed_at: at(-120_000) })]);
  w.report(w.laptop, [account({ plan: null, resets_available: null, windows: [week({ used_percent: 41 })] })]);
  assert.deepEqual(w.seen().map((a) => [a.plan, a.resets_available, a.windows[0].used_percent, a.nodes.length]), [['Max', 2, 41, 2]]);
});
