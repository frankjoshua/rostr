'use strict';
// ponytail: one list in code; adding a channel type = one module + one line here.
const CHANNEL_TYPES = Object.freeze(Object.fromEntries(
  [require('./herdr-pane'), require('./buzz')].map((t) => [t.id, t]),
));

const getChannelType = (id) => (Object.prototype.hasOwnProperty.call(CHANNEL_TYPES, id) ? CHANNEL_TYPES[id] : null);

module.exports = { CHANNEL_TYPES, getChannelType };
