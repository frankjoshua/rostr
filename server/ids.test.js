const test = require('node:test');
const assert = require('node:assert/strict');
const { uuidv7, UUID_RE } = require('./ids');

test('format: lowercase hyphenated, version 7, RFC variant', () => {
  const id = uuidv7();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(id[14], '7');
  assert.match(id[19], /[89ab]/);
  assert.match(id, UUID_RE);
});

test('first 48 bits are the millisecond timestamp', () => {
  const ms = Date.parse('2030-01-02T03:04:05.678Z');
  const id = uuidv7(ms);
  assert.equal(parseInt(id.replace(/-/g, '').slice(0, 12), 16), ms);
});

test('ids sort in creation order, even within one millisecond', () => {
  const ids = Array.from({ length: 5000 }, () => uuidv7());
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(new Set(ids).size, ids.length);
});

test('a later timestamp sorts after, an earlier clock still sorts after', () => {
  const a = uuidv7(Date.now() + 10_000);
  const b = uuidv7(Date.now() + 20_000);
  const c = uuidv7(Date.now());           // clock stepped back
  assert.ok(a < b);
  assert.ok(b < c);
});
