'use strict';
// ponytail: one list in code; adding a channel type = one module + one line here. A type names the hosts it works
// on (`hosts`): a Buzz bridge runs on a herdr pane and nowhere else, a T3 Code thread is reached in T3 Code.
const ALL = [require('./herdr-pane'), require('./buzz'), require('./t3-thread')];
const CHANNEL_TYPES = Object.freeze(Object.fromEntries(ALL.map((t) => [t.id, t])));

const getChannelType = (id) => (Object.prototype.hasOwnProperty.call(CHANNEL_TYPES, id) ? CHANNEL_TYPES[id] : null);
// The types a node of that host has: its hello's channel_types, and the only ones it attaches, observes or reports.
const channelTypesFor = (host) => Object.fromEntries(ALL.filter((t) => t.hosts.includes(host)).map((t) => [t.id, t]));

module.exports = { CHANNEL_TYPES, getChannelType, channelTypesFor };
