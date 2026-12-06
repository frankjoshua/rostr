'use strict';
// herdr names: the node's per-session handle for an agent. Derived, never an identity (spec §4).
// herdr accepts /^[a-z][a-z0-9_-]{0,31}$/ and refuses duplicates in one session (agent_name_taken).
const MAX = 32;
const SUFFIX_BASE = 25; // 25 + '-' + 6 hex = 32

function herdrBase(name) {
  const slug = String(name ?? '').toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'agent';
  return (/^[a-z]/.test(slug) ? slug : `a-${slug}`).slice(0, MAX);
}

// The id-suffixed form, also the node's agent_name_taken fallback. Last 6 hex = UUIDv7 random bits.
// Idempotent: a name already carrying this id's tail is returned as is.
function idSuffixed(name, id) {
  const tail = `-${id.replace(/-/g, '').slice(-6)}`;
  return name.endsWith(tail) ? name : `${name.slice(0, SUFFIX_BASE)}${tail}`;
}

// agents: [{id, name}] desired on one node. takenNames: Set of herdr names held by panes
// not bound to any of these agents. Oldest id keeps the plain name. Pure and deterministic.
function assignHerdrNames(agents, takenNames) {
  const out = new Map();
  const used = new Set();
  for (const a of [...agents].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))) {
    const base = herdrBase(a.name);
    const name = takenNames.has(base) || used.has(base) ? idSuffixed(base, a.id) : base;
    out.set(a.id, name);
    used.add(name);
  }
  return out;
}

module.exports = { herdrBase, assignHerdrNames, idSuffixed };
