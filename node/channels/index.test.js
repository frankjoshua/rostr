const test = require('node:test');
const assert = require('node:assert/strict');
const { CHANNEL_TYPES, getChannelType } = require('./index');

test('registry lists herdr-pane and buzz, each with the plug-in shape', () => {
  assert.deepEqual(Object.keys(CHANNEL_TYPES).sort(), ['buzz', 'herdr-pane']);
  for (const [id, t] of Object.entries(CHANNEL_TYPES)) {
    assert.equal(t.id, id);
    assert.equal(t.version, 1);
    assert.ok(['observed', 'configured'].includes(t.source));
    assert.equal(typeof t.validate, 'function');
    assert.equal(typeof t.display, 'function');
    // a configured type keeps a live attachment; an observed one has none
    for (const f of ['status', 'attach', 'detach']) assert.equal(typeof t[f], t.source === 'configured' ? 'function' : 'undefined', `${id}.${f}`);
  }
  assert.ok(Object.isFrozen(CHANNEL_TYPES));
});

test('getChannelType: known id → plug-in, unknown → null', () => {
  assert.equal(getChannelType('buzz'), CHANNEL_TYPES.buzz);
  assert.equal(getChannelType('herdr-pane'), CHANNEL_TYPES['herdr-pane']);
  assert.equal(getChannelType('slack'), null);
  assert.equal(getChannelType('toString'), null);
  assert.equal(getChannelType(undefined), null);
});
