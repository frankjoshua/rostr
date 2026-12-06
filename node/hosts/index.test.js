'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getHost, hostTypes } = require('./index');
const { adapterProblems } = require('./contract');

test('every host listed keeps the adapter contract under its own type', () => {
  assert.deepEqual(hostTypes(), ['herdr', 't3code']);
  for (const type of hostTypes()) assert.deepEqual(adapterProblems(getHost(type), type), [], type);
});

test('getHost: a listed type → its adapter, anything else → null', () => {
  assert.equal(getHost('herdr').type, 'herdr');
  assert.equal(getHost('t3code').type, 't3code');
  assert.equal(getHost('screen'), null);
  assert.equal(getHost('toString'), null);
  assert.equal(getHost(undefined), null);
});
