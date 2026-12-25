'use strict';
// Values that reach comparisons and command lines from the API, the server or a host, in one canonical form.
// Both ends use these, so what the server stores is what the node compares.
const path = require('node:path');

// A folder as a host reports one: absolute, without `.`, `..`, doubled or trailing slashes. Anything else → null.
const cleanCwd = (p) => (typeof p === 'string' && p.startsWith('/') && !p.includes('\0')
  ? path.posix.normalize(p).replace(/(.)\/+$/, '$1') : null);

// A session reference becomes one argument of the agent's command line (`--resume <id>`): never one that reads as
// an option, never control characters. Anything else → null (no session: the agent continues its newest one).
const cleanSession = (s) => (typeof s === 'string' && s.length > 0 && s.length <= 1024 && !s.startsWith('-')
  && !/[\u0000-\u001f\u007f]/.test(s) ? s : null);

// Text a host showed (a thread title, a workspace label), as rostr keeps a name or a label: well-formed, at most 64
// UTF-16 units and never half of a pair, so it is stored as sent and a node that compares it finds it unchanged.
const MAX_NAME = 64;
const cut = (s) => (s.length <= MAX_NAME ? s : s.slice(0, (s.charCodeAt(MAX_NAME - 1) & 0xfc00) === 0xd800 ? MAX_NAME - 1 : MAX_NAME));
// A name: trimmed too. Nothing left → null.
const cleanName = (s) => (typeof s === 'string' && cut(s.toWellFormed().trim()).trim()) || null;
const cleanLabel = (s) => (typeof s === 'string' && s ? cut(s.toWellFormed()) : null);
// One short line without control characters. Nothing left → null.
const cleanLine = (s, max) => (typeof s === 'string' && s.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, max)) || null;

module.exports = { cleanCwd, cleanSession, cleanName, cleanLabel, cleanLine, MAX_NAME };
