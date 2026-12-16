'use strict';

const UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseSleepAfter(value) {
  const parts = typeof value === 'string' && /^([1-9]\d*)([smhd])$/.exec(value);
  if (!parts) return null;
  const ms = Number(parts[1]) * UNITS[parts[2]];
  return Number.isSafeInteger(ms) ? ms : null;
}

function sleepDelay(global, override, spaceOverride = null) {
  const effective = override ?? spaceOverride;
  if (!parseSleepAfter(global) || effective === 'never') return null;
  return parseSleepAfter(effective) ? effective : global;
}

function idleSince(agent) {
  const { last_active_at: worked, last_wake_at: woke, created_at: created } = agent;
  if (!worked) return woke ?? created ?? null;
  return Date.parse(woke) > Date.parse(worked) ? woke : worked;
}

module.exports = { parseSleepAfter, sleepDelay, idleSince };
