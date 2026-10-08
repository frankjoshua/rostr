const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanTokens, workspaceTokens } = require('./tokens');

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

test('sorted by (source, name), capped at the first 16 in that order, extra fields dropped', () => {
  const many = Array.from({ length: 20 }, (_, i) => t(`n${String(i).padStart(2, '0')}`, 'v')).reverse();
  const out = cleanTokens([{ ...t('zz', 'v', 'a'), extra: 1 }, ...many]);
  assert.equal(out.length, 16);
  assert.deepEqual(out[0], t('zz', 'v', 'a'));
  assert.deepEqual(out.slice(1).map((x) => x.name), Array.from({ length: 15 }, (_, i) => `n${String(i).padStart(2, '0')}`));
});

test('workspaceTokens: herdr {name: text} → herdr-workspace tokens, glyphs byte-exact', () => {
  assert.deepEqual(workspaceTokens({ mr_opened: `${GLYPH} 3`, ci: 'ok', Bad: 'x', n: null }), [t('ci', 'ok'), t('mr_opened', `${GLYPH} 3`)]);
  assert.deepEqual(workspaceTokens(undefined), []);
  assert.deepEqual(workspaceTokens(['x']), []);
});
