const test = require('node:test');
const assert = require('node:assert/strict');
const { herdrBase, assignHerdrNames, idSuffixed } = require('./names');

const HERDR_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const OLD = '0192f1c4-7e10-7a00-8000-00000aa3f9c2';   // sorts first
const NEW = '0192f1c4-9b22-7c00-8000-0000017b4d01';

test('herdrBase: lower-cases and turns anything outside [a-z0-9_-] into -', () => {
  assert.equal(herdrBase('CIO'), 'cio');
  assert.equal(herdrBase('rover nav'), 'rover-nav');
  assert.equal(herdrBase('personal_assistant'), 'personal_assistant');
  assert.equal(herdrBase('Café.Ops'), 'caf-ops');
});

test('herdrBase: collapses runs of - and trims them from both ends', () => {
  assert.equal(herdrBase('Work Team / Ops!!'), 'work-team-ops');
  assert.equal(herdrBase('--x--'), 'x');
  assert.equal(herdrBase('a - - b'), 'a-b');
});

test('herdrBase: prefixes a- when the slug does not start with a letter', () => {
  assert.equal(herdrBase('42'), 'a-42');
  assert.equal(herdrBase('_x'), 'a-_x');
  assert.equal(herdrBase('3D printer'), 'a-3d-printer');
});

test('herdrBase: cuts to 32 characters, after the prefix', () => {
  assert.equal(herdrBase('a'.repeat(64)), 'a'.repeat(32));
  assert.equal(herdrBase('9'.repeat(40)), `a-${'9'.repeat(30)}`);
});

test('herdrBase: nothing usable → agent', () => {
  assert.equal(herdrBase(''), 'agent');
  assert.equal(herdrBase('***'), 'agent');
  assert.equal(herdrBase('---'), 'agent');
  assert.equal(herdrBase(null), 'agent');
});

test('herdrBase: every result is a valid herdr name', () => {
  for (const n of ['CIO', 'rover nav', '42', '_', 'Ünïcødé', ' ', 'x'.repeat(100), '-a-', 'a_b-9', '🚀 launch']) {
    assert.match(herdrBase(n), HERDR_NAME, n);
  }
});

test('assignHerdrNames: distinct names keep their base', () => {
  const m = assignHerdrNames([{ id: OLD, name: 'CIO' }, { id: NEW, name: 'rover-nav' }], new Set());
  assert.deepEqual([...m], [[OLD, 'cio'], [NEW, 'rover-nav']]);
});

test('assignHerdrNames: two agents with the same name → older id keeps it, newer gets the last 6 hex of its id', () => {
  const m = assignHerdrNames([{ id: NEW, name: 'CIO' }, { id: OLD, name: 'cio' }], new Set());
  assert.equal(m.get(OLD), 'cio');
  assert.equal(m.get(NEW), 'cio-7b4d01');
});

test('assignHerdrNames: a base held by an unbound pane is suffixed', () => {
  const m = assignHerdrNames([{ id: OLD, name: 'CIO' }], new Set(['cio']));
  assert.equal(m.get(OLD), 'cio-a3f9c2');
});

test('assignHerdrNames: base taken by a pane and shared by two agents → both suffixed, distinct', () => {
  const m = assignHerdrNames([{ id: OLD, name: 'cio' }, { id: NEW, name: 'cio' }], new Set(['cio']));
  assert.deepEqual([m.get(OLD), m.get(NEW)], ['cio-a3f9c2', 'cio-7b4d01']);
});

test('assignHerdrNames: suffix form cuts the base to 25 and stays a valid 32-char herdr name', () => {
  const long = 'x'.repeat(40);
  const m = assignHerdrNames([{ id: OLD, name: long }, { id: NEW, name: long }], new Set());
  assert.equal(m.get(OLD), 'x'.repeat(32));
  assert.equal(m.get(NEW), `${'x'.repeat(25)}-7b4d01`);
  assert.equal(m.get(NEW).length, 32);
  assert.match(m.get(NEW), HERDR_NAME);
});

test('assignHerdrNames: deterministic regardless of input order; inputs untouched', () => {
  const agents = [{ id: NEW, name: 'ops' }, { id: OLD, name: 'Ops' }];
  const taken = new Set(['support']);
  const a = assignHerdrNames(agents, taken);
  const b = assignHerdrNames([...agents].reverse(), taken);
  assert.deepEqual([...a].sort(), [...b].sort());
  assert.deepEqual(agents.map((x) => x.id), [NEW, OLD]);
  assert.deepEqual([...taken], ['support']);
});

test('assignHerdrNames: no agents → empty map', () => {
  assert.equal(assignHerdrNames([], new Set(['cio'])).size, 0);
});

test('idSuffixed: name, dash, last 6 hex of the id', () => {
  assert.equal(idSuffixed('cio', '0192f1c4-0000-7000-8000-000000a3f9c2'), 'cio-a3f9c2');
  assert.equal(idSuffixed('cio', NEW), 'cio-7b4d01');
});

test('idSuffixed: a 32-char name is cut to 25 before the tail', () => {
  const s = idSuffixed('y'.repeat(32), OLD);
  assert.equal(s, `${'y'.repeat(25)}-a3f9c2`);
  assert.equal(s.length, 32);
  assert.match(s, HERDR_NAME);
});

test('idSuffixed: idempotent on an already-suffixed name', () => {
  assert.equal(idSuffixed('cio-a3f9c2', OLD), 'cio-a3f9c2');
  const long = idSuffixed('y'.repeat(32), OLD);
  assert.equal(idSuffixed(long, OLD), long);
  assert.equal(idSuffixed('cio-a3f9c2', NEW), 'cio-a3f9c2-7b4d01', 'another id’s tail is not ours');
});
