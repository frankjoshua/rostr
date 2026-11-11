const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanCwd, cleanSession } = require('./clean');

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
