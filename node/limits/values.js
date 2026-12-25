'use strict';
// Small readers for what the tools answer: their shapes are theirs and change without notice.
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v) => (isObject(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
// A number, also when sent as text (protobuf's JSON writes 64-bit integers so).
const num = (v) => { const n = typeof v === 'string' && v.trim() ? Number(v) : v; return isAmount(n) ? n : null; };
const iso = (ms) => (isAmount(ms) && ms <= 8.64e15 ? new Date(ms).toISOString() : null); // the last time a Date holds
const isoOf = (text) => (str(text) ? iso(Date.parse(text)) : null);

const HOUR = 3_600_000, DAY = 24 * HOUR;
// One name for a window whichever tool reports it: `5 hour`, `7 day`.
const windowName = (ms) => (!isAmount(ms) || ms < HOUR ? null : ms % DAY === 0 ? `${ms / DAY} day` : ms % HOUR === 0 ? `${ms / HOUR} hour` : null);
const title = (s) => s.replace(/(^|[\s_-]+)([a-z])/g, (_, gap, c) => (gap ? ' ' : '') + c.toUpperCase());

module.exports = { isObject, obj, list, str, isAmount, num, iso, isoOf, windowName, title, HOUR, DAY };
