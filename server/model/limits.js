'use strict';
const { cleanLine } = require('../../shared/clean');
const { timestamp } = require('../../shared/inference');
const { isObject } = require('./agents');

const STATES = new Set(['ok', 'signed_out', 'unavailable']);
const MAX_ACCOUNTS = 64;
const MAX_WINDOWS = 32;
const MAX_ID = 128;
const MAX_TEXT = 128;
const list = (v) => (Array.isArray(v) ? v : []);
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const text = (v) => cleanLine(v, MAX_TEXT);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function limitWindow(w) {
  if (!isObject(w) || !isId(w.id) || !Number.isFinite(w.used_percent) || w.used_percent < 0) return null;
  return { id: w.id, label: text(w.label) ?? w.id, tier: text(w.tier), used_percent: w.used_percent, duration_ms: count(w.duration_ms), resets_at: timestamp(w.resets_at) };
}

// report.limits as stored: a bad account or window is dropped, texts are cut, an id counts once. A time ahead of the
// server's clock becomes `at`, or a computer whose clock is fast would win every merge.
function cleanLimits(v, at) {
  const accounts = new Map();
  for (const a of list(v)) {
    if (accounts.size === MAX_ACCOUNTS) break;
    const provider = isObject(a) ? text(a.provider) : null;
    const observed = provider && timestamp(a.observed_at);
    if (!observed || !isId(a.id) || accounts.has(a.id) || !STATES.has(a.state)) continue;
    accounts.set(a.id, {
      id: a.id, provider, label: text(a.label), plan: text(a.plan), state: a.state, observed_at: observed < at ? observed : at,
      resets_available: count(a.resets_available),
      windows: a.state === 'ok' ? list(a.windows).map(limitWindow).filter(Boolean).slice(0, MAX_WINDOWS) : [],
    });
  }
  return [...accounts.values()];
}

// One account on several computers: the one with figures, then the newest; a plan or saved resets it does not tell
// (not every tool does) come from the other.
const better = (a, b) => (a.state === 'ok') - (b.state === 'ok') || cmp(a.observed_at, b.observed_at);

function limitsModel({ db, m }) {
  const store = db.prepare('UPDATE nodes SET limits = ? WHERE id = ?');

  // The accounts a node reports replace its earlier ones; a report without a list says nothing about them.
  function recordLimits(node, v, at) {
    if (!Array.isArray(v)) return;
    const limits = JSON.stringify(cleanLimits(v, at));
    if (limits !== node.limits) store.run(limits, node.id);
  }

  function listLimits(caller) {
    const accounts = new Map();
    for (const node of db.prepare('SELECT * FROM nodes WHERE limits IS NOT NULL ORDER BY name, id').all()) {
      if (!m.nodeDetail(caller, node)) continue;
      for (const found of JSON.parse(node.limits)) {
        const known = accounts.get(found.id);
        const nodes = [...(known?.nodes ?? []), { id: node.id, name: node.name }];
        const [best, other] = known && better(known, found) >= 0 ? [known, found] : [found, known];
        accounts.set(found.id, { ...best, plan: best.plan ?? other?.plan ?? null, resets_available: best.resets_available ?? other?.resets_available ?? null, nodes });
      }
    }
    return { accounts: [...accounts.values()].sort((a, b) => cmp(a.provider, b.provider) || cmp(a.label ?? '', b.label ?? '') || cmp(a.id, b.id)) };
  }

  return { recordLimits, listLimits };
}

module.exports = { limitsModel };
