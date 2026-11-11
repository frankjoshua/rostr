'use strict';
// Values that reach comparisons and command lines from the API, the server or herdr, in one canonical form.
// Both ends use these, so what the server stores is what the node compares.
const path = require('node:path');

// A folder as herdr reports one: absolute, without `.`, `..`, doubled or trailing slashes. Anything else → null.
const cleanCwd = (p) => (typeof p === 'string' && p.startsWith('/') && !p.includes('\0')
  ? path.posix.normalize(p).replace(/(.)\/+$/, '$1') : null);

// A session reference becomes one argument of the agent's command line (`--resume <id>`): never one that reads as
// an option, never control characters. Anything else → null (no session: the agent continues its newest one).
const cleanSession = (s) => (typeof s === 'string' && s.length > 0 && s.length <= 1024 && !s.startsWith('-')
  && !/[\u0000-\u001f\u007f]/.test(s) ? s : null);

module.exports = { cleanCwd, cleanSession };
