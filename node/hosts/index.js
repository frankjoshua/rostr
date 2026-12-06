'use strict';
// The systems a node can serve (spec §4). Adding one = a module in node/hosts/<type>/ and one line here. Only the
// host a node's config names is loaded.
const HOSTS = {
  herdr: () => require('./herdr'),
  t3code: () => require('./t3code'),
};

const getHost = (type) => (Object.hasOwn(HOSTS, type) ? HOSTS[type]() : null);
const hostTypes = () => Object.keys(HOSTS);

module.exports = { getHost, hostTypes };
