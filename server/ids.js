'use strict';
const { randomBytes } = require('node:crypto');

// UUIDv7 (RFC 9562): 48-bit Unix ms, version 7, 12-bit counter in rand_a so ids made
// in the same millisecond still sort in creation order (method 1), variant 10, 62 random bits.
let lastMs = 0;
let counter = 0;

function uuidv7(now = Date.now()) {
  const b = randomBytes(16);
  let ms = now;
  if (ms > lastMs) {
    lastMs = ms;
    counter = b.readUInt16BE(6) & 0x7ff; // random start, leaves room to count up
  } else {
    ms = lastMs;                          // clock went back or same ms: keep order
    counter += 1;
    if (counter > 0xfff) { lastMs += 1; ms = lastMs; counter = 0; }
  }
  b.writeUIntBE(ms, 0, 6);
  b[6] = 0x70 | (counter >> 8);
  b[7] = counter & 0xff;
  b[8] = 0x80 | (b[8] & 0x3f);
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
module.exports = { uuidv7, UUID_RE };
