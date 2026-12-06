const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanCwd, cleanSession, cleanName, cleanLabel } = require('./clean');

test('cleanCwd: one spelling per absolute folder; anything else is null', () => {
  assert.equal(cleanCwd('/home/alice/src/app/'), '/home/alice/src/app');
  assert.equal(cleanCwd('/home/alice//src/./app/../app'), '/home/alice/src/app');
  assert.equal(cleanCwd('/'), '/');
  for (const bad of ['src/app', '~/src/app', '', null, undefined, 7, '/a\0b']) assert.equal(cleanCwd(bad), null);
});

test('cleanSession: an id or a path, never something an agent would read as an option', () => {
  assert.equal(cleanSession('0f8fad5b-d9cb-469f-a165-70867728950e'), '0f8fad5b-d9cb-469f-a165-70867728950e');
  assert.equal(cleanSession('/home/alice/.omp/agent/sessions/a/2026_x.jsonl'), '/home/alice/.omp/agent/sessions/a/2026_x.jsonl');
  for (const bad of ['--dangerously-skip-permissions', '-x', '', 'a\nb', 'a\u0000', 'x'.repeat(1025), null, {}, 5]) {
    assert.equal(cleanSession(bad), null);
  }
});

test('cleanName, cleanLabel: at most 64 UTF-16 units, never half a pair, well-formed; a name is trimmed, nothing left is null', () => {
  assert.equal(cleanName('  Fix the flaky test \n'), 'Fix the flaky test');
  assert.equal(cleanName('x'.repeat(70)), 'x'.repeat(64));
  assert.equal(cleanName(`${'x'.repeat(63)}\u{1F600}tail`), 'x'.repeat(63)); // the pair would be cut in half
  assert.equal(cleanName(`${'x'.repeat(62)}\u{1F600}tail`), `${'x'.repeat(62)}\u{1F600}`);
  assert.equal(cleanName(`${'x'.repeat(63)} y`), 'x'.repeat(63)); // the cut left a space at the end
  assert.equal(cleanName('a\ud83db'), 'a\ufffdb'); // what a database would store for a lone surrogate
  for (const v of ['', '   ', null, undefined, 7, {}]) assert.equal(cleanName(v), null);
  assert.equal(cleanLabel(' kept as shown '), ' kept as shown ');
  assert.equal(cleanLabel('y'.repeat(65)), 'y'.repeat(64));
  for (const v of ['', null, 7]) assert.equal(cleanLabel(v), null);
  for (const v of ['Fix the flaky test', 'x'.repeat(64)]) assert.equal(cleanName(cleanName(v)), cleanName(v)); // stable
});
