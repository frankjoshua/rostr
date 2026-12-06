const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanTokens } = require('./tokens');

const GLYPH = '\u{F04C2}'; // a supplementary-plane icon-font glyph: two UTF-16 units, one code point
const t = (name, text, source = 'herdr-workspace') => ({ source, name, text });

test('token names match ^[a-z][a-z0-9_-]{0,31}$; others drop', () => {
  const ok = ['a', 'mr_opened', 'x-1', 'a'.repeat(32)];
  const bad = ['', 'A', '1a', '_a', 'a b', 'a.b', 'a'.repeat(33), 'é'];
  assert.deepEqual(cleanTokens([...ok, ...bad].map((n) => t(n, 'v'))).map((x) => x.name), [...ok].sort());
});

test('text is at most 120 code points: supplementary-plane glyphs count once; non-strings drop', () => {
  assert.equal(GLYPH.length, 2);
  assert.deepEqual(cleanTokens([t('a', GLYPH.repeat(120))]), [t('a', GLYPH.repeat(120))]);
  assert.deepEqual(cleanTokens([t('a', GLYPH.repeat(121)), t('b', 'x'.repeat(121))]), []);
  assert.deepEqual(cleanTokens([t('a', 3), t('b', null), t('c', { x: 1 }), t('d', '')]), [t('d', '')]);
  assert.deepEqual(cleanTokens([t('a', 'v', 's'.repeat(65)), t('b', 'v', 7), null, 'x']), []);
  assert.deepEqual(cleanTokens('nope'), []);
});

test('sorted by (source, name), each source capped at its first 16 by name, extra fields dropped', () => {
  const names = (n) => Array.from({ length: n }, (_, i) => `n${String(i).padStart(2, '0')}`);
  const many = names(20).map((n) => t(n, 'v')).reverse();
  const out = cleanTokens([{ ...t('zz', 'v', 'a'), extra: 1 }, ...many]);
  assert.equal(out.length, 17);
  assert.deepEqual(out[0], t('zz', 'v', 'a'));
  assert.deepEqual(out.slice(1).map((x) => x.name), names(16));
});

test('one source never squeezes out another; the same name from two sources is kept twice; at most 32', () => {
  const from = (source, v) => Array.from({ length: 20 }, (_, i) => t(`n${String(i).padStart(2, '0')}`, v, source));
  const out = cleanTokens([...from('herdr-pane', 'p'), ...from('herdr-workspace', 'w')]);
  assert.equal(out.length, 32);
  assert.deepEqual(out.slice(0, 16).map((x) => [x.source, x.text]), Array(16).fill(['herdr-pane', 'p']));
  assert.deepEqual(out.slice(16).map((x) => [x.source, x.text]), Array(16).fill(['herdr-workspace', 'w']));
  assert.deepEqual(cleanTokens([t('prompt', 'w'), t('prompt', 'p', 'herdr-pane')]), [t('prompt', 'p', 'herdr-pane'), t('prompt', 'w')]);
  assert.equal(cleanTokens(['a', 'b', 'c'].flatMap((s) => from(s, 'v').slice(0, 16))).length, 32);
});
