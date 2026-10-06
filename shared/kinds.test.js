const test = require('node:test');
const assert = require('node:assert/strict');
const { KINDS, isKind } = require('./kinds');

test('kinds table has claude, codex, pi, omp with resume args', () => {
  assert.deepEqual(KINDS.claude.resumeArgs('abc'), ['--resume', 'abc']);
  assert.deepEqual(KINDS.codex.resumeArgs('abc'), ['resume', 'abc']);
  assert.deepEqual(KINDS.pi.resumeArgs('abc'), ['--session', 'abc']);
  assert.deepEqual(KINDS.omp.resumeArgs('x'), ['--resume=x']);
  assert.equal(KINDS.claude.herdrKind, 'claude');
  assert.equal(KINDS.omp.herdrKind, 'omp');
  assert.equal(KINDS.claude.sessionSource, 'herdr:claude');
  assert.equal(KINDS.omp.sessionSource, 'herdr:omp');
});

test('isKind accepts table rows only', () => {
  for (const k of ['claude', 'codex', 'pi', 'omp']) assert.equal(isKind(k), true);
  assert.equal(isKind('gemini'), false);
  assert.equal(isKind('toString'), false);
});

test('names are labels: kinds no longer exports a name regex', () => {
  assert.equal(require('./kinds').NAME_RE, undefined);
});
