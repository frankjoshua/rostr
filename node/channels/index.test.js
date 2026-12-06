const test = require('node:test');
const assert = require('node:assert/strict');
const { CHANNEL_TYPES, getChannelType } = require('./index');

test('registry lists every channel type, each with the plug-in shape', () => {
  assert.deepEqual(Object.keys(CHANNEL_TYPES).sort(), ['buzz', 'herdr-pane', 't3-thread']);
  for (const [id, t] of Object.entries(CHANNEL_TYPES)) {
    assert.equal(t.id, id);
    assert.equal(t.version, 1);
    assert.ok(['observed', 'configured'].includes(t.source));
    assert.equal(typeof t.validate, 'function');
    assert.equal(typeof t.display, 'function');
    assert.equal(typeof t.label, 'function');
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

test('channelTypesFor: the types that work on a host; every type names its hosts', () => {
  const { channelTypesFor } = require('./index');
  assert.deepEqual(Object.keys(channelTypesFor('herdr')).sort(), ['buzz', 'herdr-pane']);
  assert.equal(channelTypesFor('herdr').buzz, CHANNEL_TYPES.buzz);
  assert.deepEqual(Object.keys(channelTypesFor('t3code')), ['t3-thread']);
  assert.deepEqual(channelTypesFor('somewhere-else'), {});
  for (const t of Object.values(CHANNEL_TYPES)) assert.ok(Array.isArray(t.hosts) && t.hosts.length > 0, t.id);
});
