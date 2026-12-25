'use strict';

const SOURCE = /^[a-z][a-z0-9_-]{0,63}(?![\s\S])/;
const NON_PRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/u;
const TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,9})?(Z|[+-]\d\d:\d\d)(?![\s\S])/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.length <= max && value.trim() && !NON_PRINTABLE.test(value) ? value : null;

function timestamp(value) {
  if (typeof value !== 'string') return null;
  const match = TIME.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const days = new Date(`${year}-${month}-01T00:00:00Z`);
  if (!Number.isFinite(days.getTime())) return null;
  days.setUTCMonth(days.getUTCMonth() + 1, 0);
  if (+day < 1 || +day > days.getUTCDate() || +hour > 23 || +minute > 59 || +second > 59) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function observation(value, first, firstMax, second, secondMax) {
  if (!object(value) || typeof value.source !== 'string' || !SOURCE.test(value.source)) return null;
  const a = text(value[first], firstMax);
  const b = text(value[second], secondMax);
  if (a === null && b === null) return null;
  return { [first]: a, [second]: b, source: value.source, reported_at: timestamp(value.reported_at) };
}

function cleanInference(value) {
  if (!object(value)) return null;
  const model = observation(value.model, 'id', 256, 'provider', 128);
  const effort = observation(value.effort, 'configured', 64, 'level', 64);
  return model === null && effort === null ? null : { model, effort };
}

// Canonical field order makes equality independent of input key order and report timestamps.
function inferenceIdentity(value) {
  const clean = cleanInference(value);
  if (clean === null) return 'null';
  const { model, effort } = clean;
  return JSON.stringify({
    model: model && { id: model.id, provider: model.provider, source: model.source },
    effort: effort && { configured: effort.configured, level: effort.level, source: effort.source },
  });
}

module.exports = { cleanInference, inferenceIdentity, timestamp };
