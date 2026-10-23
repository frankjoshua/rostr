const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanInference, inferenceIdentity } = require('./inference');

const model = (extra = {}) => ({ id: 'vendor/model/revision', provider: 'custom-provider', source: 'omp-response', reported_at: null, ...extra });
const effort = (extra = {}) => ({ configured: 'auto', level: 'high', source: 'omp-thinking', reported_at: null, ...extra });

test('inference preserves raw main observations, whitelists fields and does not mutate input', () => {
  const input = { model: model({ filename: '/private/session.jsonl', api_key: 'secret' }),
    effort: effort({ message: 'private content', family: 'opaque' }), path: '/private', messages: ['private'] };
  const original = structuredClone(input);
  assert.deepEqual(cleanInference(input), { model: model(), effort: effort() });
  assert.deepEqual(input, original);
  assert.equal(JSON.stringify(cleanInference(input)).includes('private'), false);
});

test('inference requires a safe provenance identifier and at least one usable value per observation', () => {
  for (const value of [null, undefined, false, 'model', [], {}, { model: [] }, { effort: {} }]) assert.equal(cleanInference(value), null);
  for (const source of [null, '', '/private/session.jsonl', 'message content', 'source\ntext', 'source\n', 's'.repeat(65), 'a@account']) {
    assert.equal(cleanInference({ model: model({ source }), effort: null }), null);
  }
  assert.equal(cleanInference({ model: model({ id: null, provider: null }), effort: effort({ configured: null, level: null }) }), null);
  assert.deepEqual(cleanInference({ model: { provider: 'alternative', source: 'codex-session' } }),
    { model: model({ id: null, provider: 'alternative', source: 'codex-session' }), effort: null });
});

test('inference normalizes malformed pieces independently without losing valid observations', () => {
  assert.deepEqual(cleanInference({ model: model({ id: { raw: 'secret' }, provider: 'ok', reported_at: {} }), effort: 42 }),
    { model: model({ id: null, provider: 'ok' }), effort: null });
  for (const bad of ['', '   ', '\nsecret', 'x\u007f', 'x\u0085', 'x\u202e', 'x\u2028', 42, {}, []]) {
    assert.deepEqual(cleanInference({ model: model({ id: bad }), effort: effort({ configured: bad }) }),
      { model: model({ id: null }), effort: effort({ configured: null }) });
  }
  assert.deepEqual(cleanInference({ model: model({ id: 'x'.repeat(257), provider: 'x'.repeat(129) }), effort: effort({ configured: 'x'.repeat(65) }) }),
    { model: null, effort: effort({ configured: null }) });
  assert.deepEqual(cleanInference({ model: model({ id: 'x'.repeat(256), provider: 'x'.repeat(128) }), effort: effort({ level: 'x'.repeat(64) }) }),
    { model: model({ id: 'x'.repeat(256), provider: 'x'.repeat(128) }), effort: effort({ level: 'x'.repeat(64) }) });
});

test('unknown effort is not off and configured auto is independent from the reported level', () => {
  assert.deepEqual(cleanInference({ effort: { configured: 'off', source: 'omp-thinking' } }),
    { model: null, effort: effort({ configured: 'off', level: null }) });
  assert.deepEqual(cleanInference({ effort: { level: 'high', source: 'claude-response' } }),
    { model: null, effort: effort({ configured: null, source: 'claude-response' }) });
  assert.deepEqual(cleanInference({ effort: effort() }), { model: null, effort: effort() });
  assert.equal(cleanInference({ effort: null }), null);
});

test('reported timestamps normalize valid explicit times and never invent missing times', () => {
  assert.deepEqual(cleanInference({ model: model({ reported_at: '2026-10-06T14:00:00+02:00' }), effort: effort({ reported_at: 'invalid' }) }),
    { model: model({ reported_at: '2026-10-06T12:00:00.000Z' }), effort: effort() });
  for (const reported_at of [undefined, null, '', 'today', '123', 123, {}, '2026-10-06', '2026-10-06T12:00:00']) {
    assert.equal(cleanInference({ model: model({ reported_at }) }).model.reported_at, null);
  }
  for (const reported_at of ['2026-02-30T12:00:00Z', '2026-13-01T12:00:00Z', '2026-10-06T24:00:00Z', '2026-10-06T12:60:00Z']) {
    assert.equal(cleanInference({ model: model({ reported_at }) }).model.reported_at, null);
  }
});

test('semantic identity ignores times and unknown keys but distinguishes raw values, provenance and absence', () => {
  const input = { model: model(), effort: effort() };
  assert.equal(inferenceIdentity(input), inferenceIdentity({ model: model({ reported_at: '2026-10-06T12:00:00Z', secret: 'not retained' }), effort: effort({ reported_at: '2026-10-07T12:00:00Z' }) }));
  for (const changed of [
    { ...input, model: model({ id: 'different' }) }, { ...input, model: model({ provider: 'alternative' }) },
    { ...input, model: model({ source: 'omp-selection' }) }, { ...input, effort: effort({ configured: 'high' }) },
    { ...input, effort: effort({ level: 'xhigh' }) }, { ...input, effort: effort({ source: 'claude-response' }) },
    { model: model(), effort: null }, null,
  ]) assert.notEqual(inferenceIdentity(input), inferenceIdentity(changed));
  assert.equal(inferenceIdentity({ model: {}, effort: {} }), inferenceIdentity(null));
});
