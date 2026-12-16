'use strict';
const { createHash, randomBytes } = require('node:crypto');
const { can, roleAllows } = require('../../shared/access');
const { parseSleepAfter } = require('../../shared/sleep');
const { uuidv7 } = require('../ids');
const { fail } = require('./errors');

const ROLES = ['viewer', 'member', 'operator', 'owner'];
const SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_PREFERENCE_BYTES = 65536;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const TAILSCALE_CLAIMS_MS = 24 * 3600_000;

const parse = (s) => (s == null ? null : JSON.parse(s));
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

// RFC 4648 base32, lower case, no padding: 32 bytes → 52 characters.
function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
const newToken = () => `rostr_${base32(randomBytes(32))}`;

function requireName(name, what = 'name') {
  if (typeof name !== 'string' || !name.trim() || name.length > 64) fail('bad_request', `${what} must be 1..64 characters`);
  return name.trim();
}

const rowToGrant = (r) => ({ ...r, subject: parse(r.subject), object: parse(r.object) });

function findCredential(db, provider, subject) {
  return db.prepare(`SELECT c.*, p.type principal_type, p.name principal_name, p.disabled_at principal_disabled_at
    FROM credentials c JOIN principals p ON p.id = c.principal_id WHERE c.provider = ? AND c.subject = ?`).get(provider, subject) || null;
}

function touchCredential(db, id, at, claims) {
  if (claims === undefined) db.prepare('UPDATE credentials SET last_used_at = ? WHERE id = ?').run(at, id);
  else db.prepare('UPDATE credentials SET last_used_at = ?, claims = ? WHERE id = ?').run(at, JSON.stringify(claims), id);
}

// The `subject` shape shared/access can() takes: credentials, candidate grants, token scope.
function subjectFor(db, principalId, scope = null) {
  const credentials = db.prepare('SELECT provider, claims, revoked_at FROM credentials WHERE principal_id = ? AND revoked_at IS NULL')
    .all(principalId).map((c) => ({ ...c, claims: parse(c.claims) }));
  const grants = db.prepare(`SELECT * FROM grants WHERE revoked_at IS NULL
    AND ((subject_type = 'principal' AND json_extract(subject, '$.principal') = ?) OR subject_type = 'claim')`)
    .all(principalId).map(rowToGrant);
  return { principalId, credentials, grants, scope };
}

function tailscaleClaims(login, nowMs) {
  return { values: { email: login, domain: login.includes('@') ? login.split('@')[1] : null },
    expires_at: new Date(nowMs + TAILSCALE_CLAIMS_MS).toISOString() };
}

function accessModel(ctx) {
  const { db, now, m } = ctx;
  const callerId = (caller) => caller.principal.id;
  const canDo = (caller, verb, target) => can(caller.subject, verb, target, now());
  const agentTarget = (row) => ({ agent: { id: row.id, space_id: row.space_id, node_id: row.node_id, tags: parse(row.tags) } });
  const spaceRow = (ref) => db.prepare('SELECT * FROM spaces WHERE id = ? OR slug = ?').get(ref, ref) || null;
  const principalRow = (id) => db.prepare('SELECT * FROM principals WHERE id = ?').get(id) || null;
  const nodeRow = (id) => db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) || null;
  const spaceView = (s) => ({ id: s.id, name: s.name, slug: s.slug, join_rules: parse(s.join_rules), sleep_after: s.sleep_after ?? null, created_at: s.created_at });

  // ponytail: "server owner" (may create spaces) is the person `init` created: the oldest person principal.
  function isServerOwner(caller, verb = null) {
    const first = db.prepare("SELECT id FROM principals WHERE type = 'person' ORDER BY created_at, id LIMIT 1").get();
    return !!first && first.id === callerId(caller) && (verb ? scopeAllows(caller, verb) : caller.subject.scope == null);
  }
  const isAnySpaceOwner = (caller) => db.prepare('SELECT id FROM spaces').all().some((s) => canDo(caller, 'admin', { space: s.id }));
  // A token's scope caps everything its principal may do, what it owns included.
  const scopeAllows = (caller, verb) => caller.subject.scope == null || roleAllows(caller.subject.scope, verb);
  const isNodeOwner = (caller, nodeId, verb = 'admin') => scopeAllows(caller, verb) && nodeRow(nodeId)?.owner_id === callerId(caller);

  const readSleepAfter = db.prepare("SELECT value FROM settings WHERE key = 'sleep_after'");
  const getSleepSettings = () => ({ sleep_after: readSleepAfter.get()?.value ?? null });

  function setSleepSettings(caller, body) {
    const spaces = db.prepare('SELECT id FROM spaces').all();
    if (caller.principal.type === 'node' || (!isServerOwner(caller, 'manage')
      && (!spaces.length || !spaces.every((s) => canDo(caller, 'manage', { space: s.id }))))) {
      fail('forbidden', 'operator on every space required');
    }
    if (!body || !Object.hasOwn(body, 'sleep_after') || Object.keys(body).length !== 1
      || (body.sleep_after !== null && parseSleepAfter(body.sleep_after) === null)) {
      fail('bad_request', 'sleep_after must be a positive duration (e.g. 24h) or null');
    }
    const old = getSleepSettings().sleep_after;
    const value = body.sleep_after;
    if (value !== old) {
      m.tx(() => {
        db.prepare("INSERT INTO settings (key, value) VALUES ('sleep_after', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(value);
        m.append({ type: 'sleep_after_changed', actor_id: callerId(caller), data: { old, new: value } });
      });
    }
    return { sleep_after: value };
  }

  function getSpaceSleepSettings(caller, ref) {
    const s = spaceRow(ref);
    if (!s || !canDo(caller, 'see', { space: s.id })) fail('not_found', 'unknown space');
    return { sleep_after: s.sleep_after ?? null };
  }

  function setSpaceSleepSettings(caller, ref, body) {
    const s = spaceRow(ref);
    if (!s || !canDo(caller, 'see', { space: s.id })) fail('not_found', 'unknown space');
    if (caller.principal.type === 'node' || !canDo(caller, 'manage', { space: s.id })) {
      fail('forbidden', 'operator on the space required');
    }
    if (!body || !Object.hasOwn(body, 'sleep_after') || Object.keys(body).length !== 1
      || (body.sleep_after !== null && body.sleep_after !== 'never' && parseSleepAfter(body.sleep_after) === null)) {
      fail('bad_request', 'sleep_after must be a positive duration (e.g. 24h), never or null');
    }
    const old = s.sleep_after ?? null;
    const value = body.sleep_after;
    if (value !== old) {
      m.tx(() => {
        db.prepare('UPDATE spaces SET sleep_after = ? WHERE id = ?').run(value, s.id);
        m.append({ type: 'sleep_after_changed', actor_id: callerId(caller), space_id: s.id, data: { old, new: value } });
      });
    }
    return { sleep_after: value };
  }

  function insertPrincipal(type, name, actorId, id = uuidv7()) {
    const p = { id, type, name, created_at: now(), disabled_at: null };
    db.prepare('INSERT INTO principals (id, type, name, created_at) VALUES (?,?,?,?)').run(p.id, p.type, p.name, p.created_at);
    m.append({ type: 'principal_created', actor_id: actorId || id, node_id: type === 'node' ? id : null, data: { principal_id: id, type, name } });
    return p;
  }

  function insertCredential(principalId, provider, subject, { scope = null, claims = null }, actorId) {
    const id = uuidv7();
    db.prepare('INSERT INTO credentials (id, principal_id, provider, subject, claims, scope, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, principalId, provider, subject, claims && JSON.stringify(claims), scope, now());
    m.append({ type: 'credential_added', actor_id: actorId, data: { credential_id: id, principal_id: principalId, provider, scope } });
    return id;
  }

  function insertToken(principalId, scope, actorId) {
    const token = newToken();
    const id = insertCredential(principalId, 'token', hashToken(token), { scope }, actorId);
    return { id, token, principal_id: principalId, scope };
  }

  function insertSpace({ slug, name, join_rules = {} }) {
    const s = { id: uuidv7(), name, slug, join_rules: JSON.stringify(join_rules), created_at: now() };
    db.prepare('INSERT INTO spaces (id, name, slug, join_rules, created_at) VALUES (@id,@name,@slug,@join_rules,@created_at)').run(s);
    return s;
  }

  function insertGrant(g, actorId) {
    const row = { id: uuidv7(), subject_type: g.subject_type, subject: JSON.stringify(g.subject), role: g.role,
      object_type: g.object_type, object: JSON.stringify(g.object), expires_at: g.expires_at || null,
      issued_by: actorId, created_at: now() };
    db.prepare(`INSERT INTO grants (id, subject_type, subject, role, object_type, object, expires_at, issued_by, created_at)
      VALUES (@id,@subject_type,@subject,@role,@object_type,@object,@expires_at,@issued_by,@created_at)`).run(row);
    const grant = rowToGrant({ ...row, revoked_at: null });
    m.append({ type: 'grant_issued', actor_id: actorId, ...grantEventIds(grant), data: grant });
    return grant;
  }

  function grantEventIds(g) {
    if (g.object_type === 'agent') return { agent_id: g.object.agent, space_id: db.prepare('SELECT space_id FROM agents WHERE id = ?').get(g.object.agent)?.space_id ?? null };
    if (g.object_type === 'node') return { node_id: g.object.node };
    return { space_id: g.object.space };
  }

  function init({ owner, spaces }) {
    requireName(owner, 'owner');
    for (const s of spaces) {
      if (!SLUG_RE.test(s.slug)) fail('bad_request', `bad space slug ${s.slug}`);
      requireName(s.name, 'space name');
    }
    return m.tx(() => {
      if (db.prepare('SELECT 1 FROM principals LIMIT 1').get()) fail('conflict', 'already initialised');
      const p = insertPrincipal('person', owner.trim(), null);
      const { token } = insertToken(p.id, null, p.id);
      const out = {};
      for (const s of spaces) {
        const space = insertSpace(s);
        insertGrant({ subject_type: 'principal', subject: { principal: p.id }, role: 'owner', object_type: 'space', object: { space: space.id } }, p.id);
        out[s.slug] = space.id;
      }
      return { principal_id: p.id, token, spaces: out };
    });
  }

  const tailscaleRow = (principalId) => db.prepare("SELECT * FROM credentials WHERE principal_id = ? AND provider = 'tailscale' AND revoked_at IS NULL").get(principalId) || null;
  const linkView = (c) => ({ id: c.id, principal_id: c.principal_id, login: c.subject, created_at: c.created_at });

  function me(caller) {
    const principal = principalRow(callerId(caller));
    const credentials = db.prepare('SELECT id, provider, scope, created_at, last_used_at FROM credentials WHERE principal_id = ? AND revoked_at IS NULL ORDER BY id')
      .all(callerId(caller));
    // ponytail: claim grants are matched inside can(); /me lists the grants naming this principal.
    const grants = caller.subject.grants.filter((g) => g.subject_type === 'principal');
    return { principal: { id: principal.id, type: principal.type, name: principal.name, created_at: principal.created_at },
      tailscale_login: tailscaleRow(principal.id)?.subject ?? null, credentials, grants };
  }

  function requireApp(app) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(app)) fail('bad_request', 'app must match ^[a-z][a-z0-9_-]{0,31}$');
  }

  const readPreferences = db.prepare('SELECT revision, updated_at, value FROM preferences WHERE principal_id = ? AND app = ?');
  const createPreferences = db.prepare(`INSERT INTO preferences (principal_id, app, revision, updated_at, value)
    VALUES (?, ?, 1, ?, ?) ON CONFLICT (principal_id, app) DO NOTHING`);
  const replacePreferences = db.prepare(`UPDATE preferences SET revision = revision + 1, updated_at = ?, value = ?
    WHERE principal_id = ? AND app = ? AND revision = ?`);

  function getPreferences(caller, app) {
    requireApp(app);
    const row = readPreferences.get(callerId(caller), app);
    if (!row) fail('not_found', 'no preferences saved for this app');
    return { revision: row.revision, updated_at: row.updated_at, value: JSON.parse(row.value) };
  }

  function setPreferences(caller, app, body, expected) {
    requireApp(app);
    const { value } = body;
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(body).length !== 1) {
      fail('bad_request', 'send only value, a JSON object');
    }
    let json;
    try { json = JSON.stringify(value); } catch (e) {
      if (e instanceof RangeError) fail('bad_request', 'value is nested too deeply');
      throw e;
    }
    if (Buffer.byteLength(json) > MAX_PREFERENCE_BYTES) fail('bad_request', `value must be at most ${MAX_PREFERENCE_BYTES} bytes as JSON`);

    // Keep the conditional write and conflict snapshot together. Private preferences never enter the event log.
    return m.tx(() => {
      const updated_at = now();
      const written = expected === undefined
        ? createPreferences.run(callerId(caller), app, updated_at, json)
        : replacePreferences.run(updated_at, json, callerId(caller), app, expected);
      if (!written.changes) fail('conflict', 'preferences already saved at another revision', getPreferences(caller, app));
      return { revision: (expected ?? 0) + 1, updated_at, value };
    });
  }

  // A linked login acts as its person, so only the server owner links one: a space owner could otherwise link
  // their own login to a more powerful person.
  function requireLoginLinker(caller) {
    if (!isServerOwner(caller)) fail('forbidden', 'only the server owner links Tailscale logins');
  }
  function requireLogin(login, what) {
    if (typeof login !== 'string' || !login.trim() || login.length > 320) fail('bad_request', `${what} must be 1..320 characters`);
    return login.trim();
  }

  function createPrincipal(caller, body) {
    if (!isAnySpaceOwner(caller)) fail('forbidden', 'owner of a space required');
    if (!['person', 'service'].includes(body.type)) fail('bad_request', 'type must be person or service');
    const name = requireName(body.name);
    const login = body.tailscale_login == null ? null : requireLogin(body.tailscale_login, 'tailscale_login');
    if (login) {
      requireLoginLinker(caller);
      if (body.type !== 'person') fail('invalid', 'only a person has a Tailscale login');
    }
    const scope = body.scope ?? null;
    if (scope !== null && !ROLES.includes(scope)) fail('bad_request', 'scope must be viewer, member, operator or owner');
    return m.tx(() => {
      if (login && findCredential(db, 'tailscale', login)) fail('conflict', 'tailscale login already linked');
      const p = insertPrincipal(body.type, name, callerId(caller));
      if (login) insertCredential(p.id, 'tailscale', login, {}, callerId(caller));
      // The first token is handed to the person or service out of band; later ones they mint themselves.
      const { id, token } = insertToken(p.id, scope, callerId(caller));
      return { principal: { id: p.id, type: p.type, name: p.name, created_at: p.created_at }, token: { id, token, scope } };
    });
  }

  // One login per person; linking another replaces it. Idempotent for the login the person already has.
  function linkTailscale(caller, principalId, body) {
    requireLoginLinker(caller);
    const login = requireLogin(body.login, 'login');
    const p = principalRow(principalId);
    if (!p) fail('not_found', 'unknown principal');
    if (p.type !== 'person') fail('invalid', 'only a person has a Tailscale login');
    return m.tx(() => {
      const taken = findCredential(db, 'tailscale', login);
      if (taken && taken.principal_id !== p.id) fail('conflict', 'tailscale login already linked to another principal');
      if (!taken) {
        if (tailscaleRow(p.id)) removeTailscale(caller, p.id);
        insertCredential(p.id, 'tailscale', login, {}, callerId(caller));
      }
      return { tailscale: linkView(tailscaleRow(p.id)) };
    });
  }

  // Deleted, not revoked: (provider, subject) is unique, and the login may be linked again later.
  function unlinkTailscale(caller, principalId) {
    requireLoginLinker(caller);
    if (!principalRow(principalId)) fail('not_found', 'unknown principal');
    if (!tailscaleRow(principalId)) fail('not_found', 'no Tailscale login linked');
    m.tx(() => removeTailscale(caller, principalId));
  }
  function removeTailscale(caller, principalId) {
    const cred = tailscaleRow(principalId);
    db.prepare('DELETE FROM credentials WHERE id = ?').run(cred.id);
    m.append({ type: 'credential_revoked', actor_id: callerId(caller), data: { credential_id: cred.id, principal_id: principalId, provider: 'tailscale' } });
  }

  const rank = (role) => ROLES.indexOf(role);

  // A service acts with every grant it holds, so its tokens are for those who could have issued all of them.
  const serviceGrants = (id) => db.prepare(`SELECT * FROM grants WHERE revoked_at IS NULL AND subject_type = 'principal'
    AND json_extract(subject, '$.principal') = ?`).all(id).map(rowToGrant);
  function tokenAllowed(caller, target) {
    if (target.id === callerId(caller)) return true;
    if (target.type === 'service') return isAnySpaceOwner(caller) && serviceGrants(target.id).every((g) => hasAdmin(caller, g.object_type, g.object));
    if (target.type === 'node') return isNodeOwner(caller, target.id);
    return false;
  }

  function createToken(caller, body = {}) {
    const scope = body.scope ?? null;
    if (scope !== null && !ROLES.includes(scope)) fail('bad_request', 'scope must be viewer, member, operator or owner');
    const capped = caller.subject.scope;
    if (capped != null && (scope === null || rank(scope) > rank(capped))) fail('forbidden', `a ${capped}-scoped token can only create tokens scoped ${capped} or lower`);
    if (body.principal != null && typeof body.principal !== 'string') fail('bad_request', 'principal must be a principal id');
    const target = principalRow(body.principal || callerId(caller));
    if (!target) fail('not_found', 'unknown principal');
    if (!tokenAllowed(caller, target)) fail('forbidden', 'tokens only for yourself, your nodes, or (space owners) service principals');
    return m.tx(() => insertToken(target.id, scope, callerId(caller)));
  }

  function revokeToken(caller, id) {
    const cred = db.prepare("SELECT * FROM credentials WHERE id = ? AND provider = 'token'").get(id);
    if (!cred || cred.revoked_at) fail('not_found', 'unknown token');
    // The server owner can end any token (a leaked one, someone who left); everyone else only the ones they could mint.
    if (!isServerOwner(caller) && !tokenAllowed(caller, principalRow(cred.principal_id))) fail('forbidden', 'not your token');
    // A scoped token ends itself or tokens no wider than it; never the ones it was scoped below.
    const capped = caller.subject.scope;
    if (capped != null && id !== caller.credential.id && (cred.scope == null || rank(cred.scope) > rank(capped))) {
      fail('forbidden', `a ${capped}-scoped token can only revoke itself and tokens scoped ${capped} or lower`);
    }
    m.tx(() => {
      db.prepare('UPDATE credentials SET revoked_at = ? WHERE id = ?').run(now(), id);
      m.append({ type: 'credential_revoked', actor_id: callerId(caller), data: { credential_id: id, principal_id: cred.principal_id } });
    });
  }

  function credentialValid(id) {
    return !!db.prepare(`SELECT 1 FROM credentials c JOIN principals p ON p.id = c.principal_id
      WHERE c.id = ? AND c.revoked_at IS NULL AND p.disabled_at IS NULL`).get(id);
  }

  function listSpaces(caller) {
    const ids = new Set(db.prepare('SELECT id FROM spaces').all().map((s) => s.id).filter((id) => canDo(caller, 'see', { space: id })));
    for (const a of db.prepare('SELECT * FROM agents WHERE retired_at IS NULL').all()) {
      if (!ids.has(a.space_id) && canDo(caller, 'see', agentTarget(a))) ids.add(a.space_id);
    }
    return { spaces: db.prepare('SELECT * FROM spaces ORDER BY slug').all().filter((s) => ids.has(s.id)).map(spaceView) };
  }

  function createSpace(caller, body) {
    if (!isServerOwner(caller)) fail('forbidden', 'only the server owner creates spaces');
    if (!SLUG_RE.test(body.slug || '')) fail('bad_request', 'slug must match ^[a-z][a-z0-9-]{0,31}$');
    const name = requireName(body.name);
    const joinRules = body.join_rules ?? {};
    if (typeof joinRules !== 'object' || Array.isArray(joinRules)) fail('bad_request', 'join_rules must be an object');
    return m.tx(() => {
      if (spaceRow(body.slug)) fail('conflict', `space ${body.slug} exists`);
      const s = insertSpace({ slug: body.slug, name, join_rules: joinRules });
      insertGrant({ subject_type: 'principal', subject: { principal: callerId(caller) }, role: 'owner', object_type: 'space', object: { space: s.id } }, callerId(caller));
      return { space: spaceView(s) };
    });
  }

  // Grant objects are stored with a fixed key order so they compare as JSON text.
  function normalizeObject(type, obj) {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) fail('bad_request', 'object must be a JSON object');
    const id = (key) => (typeof obj[key] === 'string' ? obj[key] : fail('bad_request', `object.${key} must be a string`));
    if (type === 'space' || type === 'tag') {
      const s = spaceRow(id('space'));
      if (!s) fail('not_found', 'unknown space');
      if (type === 'space') return { space: s.id };
      if (typeof obj.tag !== 'string' || !obj.tag) fail('bad_request', 'tag required');
      return { space: s.id, tag: obj.tag };
    }
    if (type === 'agent') {
      if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id('agent'))) fail('not_found', 'unknown agent');
      return { agent: obj.agent };
    }
    if (type === 'node') {
      if (!nodeRow(id('node'))) fail('not_found', 'unknown node');
      return { node: obj.node };
    }
    return fail('bad_request', 'object_type must be space, agent, tag or node');
  }

  // "space:<id|slug>" · "agent:<id>" · "node:<id>" · "tag:<space>:<tag>"
  function parseObjectQuery(q) {
    const [type, a = '', ...rest] = String(q || '').split(':');
    const raw = type === 'tag' ? { space: a, tag: rest.join(':') } : { [type]: a };
    return { object_type: type, object: normalizeObject(type, raw) };
  }

  const objectTarget = (type, obj) => (type === 'agent' ? agentTarget(db.prepare('SELECT * FROM agents WHERE id = ?').get(obj.agent))
    : type === 'node' ? { node: obj.node } : { space: obj.space });
  const hasAdmin = (caller, type, obj) => (type === 'node' && isNodeOwner(caller, obj.node)) || canDo(caller, 'admin', objectTarget(type, obj));
  // An object the caller cannot even see answers like one that does not exist (`unknown`: the not_found detail).
  function requireAdmin(caller, type, obj, unknown = `unknown ${type === 'tag' ? 'space' : type}`) {
    if (hasAdmin(caller, type, obj)) return;
    const seen = (type === 'node' && isNodeOwner(caller, obj.node, 'see')) || canDo(caller, 'see', objectTarget(type, obj));
    fail(seen ? 'forbidden' : 'not_found', seen ? 'admin on the object required' : unknown);
  }

  function checkJoinRules(type, obj, subject) {
    if (type === 'node') fail('invalid', 'claim grants on nodes are not supported');
    const spaceId = type === 'agent' ? db.prepare('SELECT space_id FROM agents WHERE id = ?').get(obj.agent).space_id : obj.space;
    const rule = parse(db.prepare('SELECT join_rules FROM spaces WHERE id = ?').get(spaceId).join_rules)[subject.provider];
    const allowed = rule && (Array.isArray(rule[subject.claim]) ? rule[subject.claim].includes(subject.value) : rule[subject.claim] === subject.value);
    if (!allowed) fail('invalid', `space join_rules do not admit ${subject.provider} ${subject.claim}=${subject.value}`);
  }

  function normalizeSubject(type, subject) {
    if (subject === null || typeof subject !== 'object' || Array.isArray(subject)) fail('bad_request', 'subject must be a JSON object');
    if (type === 'principal') {
      if (typeof subject.principal !== 'string') fail('bad_request', 'subject.principal must be a principal id');
      if (!principalRow(subject.principal)) fail('not_found', 'unknown principal');
      return { principal: subject.principal };
    }
    if (type === 'claim') {
      for (const k of ['provider', 'claim', 'value']) if (typeof subject[k] !== 'string' || !subject[k]) fail('bad_request', `subject.${k} required`);
      return { provider: subject.provider, claim: subject.claim, value: subject.value };
    }
    return fail('bad_request', 'subject_type must be principal or claim');
  }

  function issueGrant(caller, body) {
    if (!ROLES.includes(body.role)) fail('bad_request', 'role must be viewer, member, operator or owner');
    if (body.expires_at != null && (typeof body.expires_at !== 'string' || Number.isNaN(Date.parse(body.expires_at)))) fail('bad_request', 'expires_at must be an ISO time');
    const subject = normalizeSubject(body.subject_type, body.subject);
    const object = normalizeObject(body.object_type, body.object);
    requireAdmin(caller, body.object_type, object);
    if (body.subject_type === 'claim') checkJoinRules(body.object_type, object, subject);
    const g = { subject_type: body.subject_type, subject, role: body.role, object_type: body.object_type, object,
      expires_at: body.expires_at ? new Date(body.expires_at).toISOString() : null };
    return { grant: m.tx(() => insertGrant(g, callerId(caller))) };
  }

  function listGrants(caller, objectQuery) {
    const { object_type, object } = parseObjectQuery(objectQuery);
    requireAdmin(caller, object_type, object);
    return { grants: db.prepare('SELECT * FROM grants WHERE object_type = ? AND object = ? AND revoked_at IS NULL ORDER BY id')
      .all(object_type, JSON.stringify(object)).map(rowToGrant) };
  }

  function revokeGrant(caller, id) {
    const row = db.prepare('SELECT * FROM grants WHERE id = ? AND revoked_at IS NULL').get(id);
    if (!row) fail('not_found', 'unknown grant');
    const g = rowToGrant(row);
    requireAdmin(caller, g.object_type, g.object, 'unknown grant');
    m.tx(() => {
      db.prepare('UPDATE grants SET revoked_at = ? WHERE id = ?').run(now(), id);
      m.append({ type: 'grant_revoked', actor_id: callerId(caller), ...grantEventIds(g), data: { grant_id: id } });
    });
  }

  return {
    canDo, scopeAllows, agentTarget, spaceRow, principalRow, nodeRow, isNodeOwner, roleAllows,
    insertPrincipal, insertToken, init, me, createPrincipal, linkTailscale, unlinkTailscale, createToken, revokeToken, credentialValid,
    listSpaces, createSpace, issueGrant, listGrants, revokeGrant,
    getPreferences, setPreferences,
    getSleepSettings, setSleepSettings, getSpaceSleepSettings, setSpaceSleepSettings,
  };
}

module.exports = { accessModel, requireName, hashToken, newToken, base32, findCredential, touchCredential, subjectFor, tailscaleClaims };
