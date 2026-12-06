'use strict';
// What every host adapter holds to (spec §4), as checks: an adapter's own test runs them over its module, over
// what open() returned and over an observe() answer, and node/hosts/index.test.js runs the first over every
// adapter listed. Each returns the problems it found, none when the contract is kept. The engine plans by the
// traits and calls the methods; a host that claims one without the other fails here, not in a pass.
const { CAN } = require('../../shared/reconcile');

const METHODS = { launch: ['launch'], rename: ['rename'], relabel: ['relabel'], close: ['close'], sleep: ['screens', 'quiet', 'sleep', 'wake'] };
// What rostr may learn of an agent's work on a host (traits.reads): its token usage, its model, its effort.
const READS = ['usage', 'model', 'effort'];
const isFn = (v) => typeof v === 'function';
const nullOr = (type) => (v) => v === null || v === undefined || typeof v === type;

// The module: its type (the key it is listed under), traits, [links] placeholders and entry points.
function adapterProblems(adapter, type) {
  const problems = [];
  const t = adapter.traits ?? {};
  if (typeof adapter.type !== 'string' || !/^[a-z][a-z0-9-]*$/.test(adapter.type)) problems.push('type must be a lowercase id');
  if (type !== undefined && adapter.type !== type) problems.push(`type "${adapter.type}" is listed as "${type}"`);
  if (!Array.isArray(t.can) || t.can.some((c) => !CAN.includes(c)) || new Set(t.can).size !== t.can.length) problems.push(`traits.can must list each of ${CAN.join(', ')} at most once`);
  if (!['rostr', 'host'].includes(t.describes)) problems.push('traits.describes must be "rostr" or "host"');
  if (typeof t.durable !== 'boolean') problems.push('traits.durable must be true or false');
  if (!['native', 'host'].includes(t.sessions)) problems.push('traits.sessions must be "native" or "host"');
  // Clients read `reads` to tell "nothing yet" from "never said here". The programs' own session files say all
  // three (node/usage); without them there is no meter, and the model and effort are what the host's instances carry.
  if (!Array.isArray(t.reads) || t.reads.some((r) => !READS.includes(r)) || new Set(t.reads).size !== t.reads.length) problems.push(`traits.reads must list each of ${READS.join(', ')} at most once`);
  else if (t.sessions === 'native' && t.reads.length !== READS.length) problems.push(`with native sessions rostr reads ${READS.join(', ')}: traits.reads must list them all`);
  else if (t.sessions === 'host' && t.reads.includes('usage')) problems.push('traits.reads: usage is read from native sessions only');
  if (!Number.isInteger(t.idlePassMs) || t.idlePassMs < 1000) problems.push('traits.idlePassMs must be a whole number of milliseconds, at least 1000');
  for (const key of Object.keys(t)) if (!['can', 'describes', 'durable', 'sessions', 'reads', 'idlePassMs'].includes(key)) problems.push(`traits.${key} is not a trait the engine knows`);
  // rostr can only name what it may rename, and expects its program only where it may start it
  if (t.describes === 'host' && Array.isArray(t.can) && t.can.includes('rename')) problems.push('a host that describes its agents is never asked to rename them');
  if (!Array.isArray(adapter.placeholders) || adapter.placeholders.some((p) => typeof p !== 'string' || !/^[a-z][a-z_]*$/.test(p))) problems.push('placeholders must be a list of names');
  for (const fn of ['settings', 'open']) if (!isFn(adapter[fn])) problems.push(`${fn} must be a function`);
  for (const fn of ['stateDir', 'names']) if (adapter[fn] !== undefined && !isFn(adapter[fn])) problems.push(`${fn} must be a function when given`);
  return problems;
}

// What open() returned: one method per thing the host can be asked (and none it does not claim: the engine reads
// some from the method being there), fate() exactly on a host that keeps a record.
function hostProblems(adapter, host) {
  const problems = [];
  const { can, durable } = adapter.traits;
  if (typeof host.id !== 'string' || !host.id) problems.push('id must say which host this is');
  for (const fn of ['observe', 'channel', 'linkValues']) if (!isFn(host[fn])) problems.push(`${fn} must be a function`);
  for (const [trait, methods] of Object.entries(METHODS)) {
    for (const fn of methods) {
      if (can.includes(trait) && !isFn(host[fn])) problems.push(`can ${trait} but has no ${fn}()`);
      if (!can.includes(trait) && host[fn] !== undefined) problems.push(`has ${fn}() but cannot ${trait}`);
    }
  }
  if (durable !== isFn(host.fate)) problems.push(durable ? 'keeps a record but has no fate()' : 'has fate() but keeps no record');
  if (host.versions !== undefined && (typeof host.versions !== 'object' || Object.values(host.versions).some((v) => typeof v !== 'string'))) problems.push('versions must be {name: text}');
  return problems;
}

// An observe() answer: every instance in neutral names (spec §4), its id unique, each fact of the type the engine
// and the server read.
function snapshotProblems(snapshot) {
  const problems = [];
  if (!Array.isArray(snapshot?.instances)) return ['observe() must answer { instances: [...] }'];
  const seen = new Set();
  for (const p of snapshot.instances) {
    const at = `instance ${JSON.stringify(p?.id)}`;
    if (typeof p?.id !== 'string' || !p.id) { problems.push(`${at}: id must be the host's own handle`); continue; }
    if (seen.has(p.id)) problems.push(`${at}: listed twice`);
    seen.add(p.id);
    for (const [key, ok] of Object.entries({
      uid: nullOr('string'), kind: nullOr('string'), name: nullOr('string'), status: nullOr('string'), session_id: nullOr('string'),
      workspace_id: nullOr('string'), workspace_label: nullOr('string'), focused: nullOr('boolean'), profile: nullOr('string'),
    })) if (!ok(p[key])) problems.push(`${at}: ${key} has the wrong type`);
    if (p.cwd != null && (typeof p.cwd !== 'string' || !p.cwd.startsWith('/'))) problems.push(`${at}: cwd must be an absolute folder`);
    if (!Array.isArray(p.tokens)) problems.push(`${at}: tokens must be a list`);
    if (!p.kind && (p.name || p.status || p.session_id)) problems.push(`${at}: shows no agent, so it has no name, status or session`);
    if (p.kind && !p.status) problems.push(`${at}: an agent has a status ("unknown" when the host does not say)`);
    if (p.owner !== undefined && (typeof p.owner !== 'object' || p.owner === null || Object.keys(p.owner).some((k) => !['instance', 'name', 'cwd'].includes(k)))) problems.push(`${at}: owner hints are instance, name, cwd`);
    for (const own of ['pane_id', 'terminal_id', 'agent_name', 'agent_status', 'herdr_name']) if (own in p) problems.push(`${at}: ${own} is a host's own name, not a neutral one`);
  }
  return problems;
}

module.exports = { adapterProblems, hostProblems, snapshotProblems };
