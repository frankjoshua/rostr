const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openDb } = require('./db');

test('foreign keys are enforced', () => {
  const db = openDb(':memory:');
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.throws(() => db.prepare("INSERT INTO credentials (id, principal_id, provider, subject, created_at) VALUES ('c', 'nobody', 'token', 'x', 'now')").run(),
    /FOREIGN KEY/);
});

test('credentials are unique per (provider, subject); space slugs are unique', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('p', 'person', 'alice', 'now')").run();
  const cred = db.prepare("INSERT INTO credentials (id, principal_id, provider, subject, created_at) VALUES (?, 'p', 'token', 'h', 'now')");
  cred.run('c1');
  assert.throws(() => cred.run('c2'), /UNIQUE/);
  const space = db.prepare("INSERT INTO spaces (id, name, slug, created_at) VALUES (?, 'P', 'personal', 'now')");
  space.run('s1');
  assert.throws(() => space.run('s2'), /UNIQUE/);
});

test('events get increasing seq; WAL on a file database; reopening keeps data', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-db-')), 'r.db');
  let db = openDb(file);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  const ins = db.prepare("INSERT INTO events (at, actor_id, type) VALUES ('now', 'p', 'x')");
  const a = ins.run().lastInsertRowid;
  const b = ins.run().lastInsertRowid;
  assert.ok(b > a);
  db.close();
  db = openDb(file);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM events').get().n, 2);
  db.close();
});

test('channels: state must fit the source; detail defaults to {}', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('p', 'person', 'alice', 'now')").run();
  db.prepare("INSERT INTO spaces (id, name, slug, created_at) VALUES ('s', 'S', 's', 'now')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('n', 'node', 'office', 'now')").run();
  db.prepare("INSERT INTO nodes (id, name, owner_id) VALUES ('n', 'office', 'p')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('a', 'agent', 'cio', 'now')").run();
  db.prepare(`INSERT INTO agents (id, space_id, name, kind, node_id, profile, cwd, principal_id, created_at)
    VALUES ('a', 's', 'cio', 'omp', 'n', 'omp', '/a', 'a', 'now')`).run();
  const ins = db.prepare("INSERT INTO channels (id, agent_id, type, config, source, state, created_by, created_at) VALUES (?, 'a', 'buzz', '{}', ?, ?, 'p', 'now')");
  for (const [i, state] of ['pending', 'attached', 'detached', 'failed'].entries()) ins.run(`c${i}`, 'configured', state);
  ins.run('o1', 'observed', 'ok');
  ins.run('o2', 'observed', 'gone');
  assert.throws(() => ins.run('x1', 'configured', 'ok'), /CHECK/);
  assert.throws(() => ins.run('x2', 'observed', 'attached'), /CHECK/);
  assert.throws(() => ins.run('x3', 'observed', 'stale'), /CHECK/);
  assert.equal(db.prepare("SELECT detail FROM channels WHERE id = 'c0'").get().detail, '{}');
  const cols = db.prepare("SELECT name FROM pragma_table_info('channels')").all().map((c) => c.name);
  assert.ok(cols.includes('config') && !cols.includes('address') && !cols.includes('checked_at'));
});

test('migration: older databases gain agent metadata and node columns on open, rows kept', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-db-')), 'old.db');
  let db = openDb(file);
  db.exec('ALTER TABLE agents DROP COLUMN reports_to'); // the agents table as released before the column
  db.exec('ALTER TABLE agents DROP COLUMN artifacts');
  db.exec('ALTER TABLE agents DROP COLUMN expires_at');
  db.exec('ALTER TABLE agents DROP COLUMN status_since');
  db.exec('ALTER TABLE instances DROP COLUMN usage_session');
  for (const col of ['sleep_after', 'asleep_at', 'idle_since', 'sleep_reason', 'sleep_uid', 'last_wake_at', 'sleep_activity_at']) {
    db.exec(`ALTER TABLE agents DROP COLUMN ${col}`);
  }
  db.exec('DROP TABLE settings');
  db.exec('ALTER TABLE instances DROP COLUMN links');
  db.exec('ALTER TABLE instances DROP COLUMN inference');
  db.exec('ALTER TABLE nodes DROP COLUMN may_sleep');
  db.exec('ALTER TABLE nodes DROP COLUMN binding_revision');
  db.exec('ALTER TABLE nodes DROP COLUMN reported');
  db.exec('ALTER TABLE instances DROP COLUMN released');
  db.exec('ALTER TABLE spaces DROP COLUMN sleep_after');
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('p', 'person', 'alice', 'now')").run();
  db.prepare("INSERT INTO spaces (id, name, slug, created_at) VALUES ('s', 'S', 's', 'now')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('n', 'node', 'office', 'now')").run();
  db.prepare("INSERT INTO nodes (id, name, owner_id) VALUES ('n', 'office', 'p')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('a', 'agent', 'cio', 'now')").run();
  db.prepare(`INSERT INTO agents (id, space_id, name, kind, node_id, profile, cwd, principal_id, created_at)
    VALUES ('a', 's', 'cio', 'omp', 'n', 'omp', '/a', 'a', 'now')`).run();
  db.prepare("INSERT INTO instances (node_id, id, agent_id, session_id, observed_at) VALUES ('n', 'w1:p1', 'a', 'S1', 'now')").run();
  const workedAt = '2026-11-15T10:00:00.000Z';
  const status = db.prepare("INSERT INTO events (at, agent_id, actor_id, type, data) VALUES (?, 'a', 'n', 'status_changed', ?)");
  status.run('2026-11-15T09:59:00.000Z', '{"old":"idle","new":"working"}');
  status.run(workedAt, '{"old":"working","new":"done"}');
  const activityAt = '2026-11-15T10:01:00.000Z';
  status.run(activityAt, '{"old":"done","new":"idle"}');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM pragma_table_info('agents') WHERE name = 'reports_to'").get().n, 0);
  db.close();
  db = openDb(file);
  assert.deepEqual(db.prepare("SELECT name, reports_to, artifacts, expires_at FROM agents WHERE id = 'a'").get(),
    { name: 'cio', reports_to: null, artifacts: '[]', expires_at: null });
  assert.deepEqual(db.prepare(`SELECT sleep_after, asleep_at, idle_since, sleep_reason, sleep_uid, last_wake_at, sleep_activity_at
    FROM agents WHERE id = 'a'`).get(), {
    sleep_after: null, asleep_at: null, idle_since: null, sleep_reason: null, sleep_uid: null, last_wake_at: null, sleep_activity_at: activityAt,
  });
  db.prepare("INSERT INTO settings (key, value) VALUES ('sleep_after', '24h')").run();
  db.prepare('DELETE FROM events').run();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM pragma_table_info('instances') WHERE name = 'links'").get().n, 1);
  assert.deepEqual(db.prepare("SELECT may_sleep, binding_revision, reported FROM nodes WHERE id = 'n'").get(),
    { may_sleep: 0, binding_revision: 0, reported: 0 });
  assert.equal(db.prepare("SELECT released FROM instances WHERE agent_id = 'a'").get().released, 0);
  assert.equal(db.prepare("SELECT sleep_after FROM spaces WHERE id = 's'").get().sleep_after, null);
  assert.deepEqual(db.prepare("SELECT id, session_id, inference FROM instances WHERE agent_id = 'a'").get(),
    { id: 'w1:p1', session_id: 'S1', inference: null });
  db.prepare("UPDATE agents SET reports_to = 'p' WHERE id = 'a'").run();
  assert.throws(() => db.prepare("UPDATE agents SET reports_to = 'nobody' WHERE id = 'a'").run(), /FOREIGN KEY/);
  const artifacts = JSON.stringify([{ url: 'https://example.net/report/', metadata: { custom: { revision: 1 } } }]);
  db.prepare("UPDATE agents SET artifacts = ? WHERE id = 'a'").run(artifacts);
  const expiresAt = '2026-11-15T12:00:00.000Z';
  db.prepare("UPDATE agents SET expires_at = ? WHERE id = 'a'").run(expiresAt);
  const inference = JSON.stringify({ model: { id: null, provider: 'custom', source: 'codex-session', reported_at: null }, effort: null });
  db.prepare("UPDATE instances SET inference = ? WHERE agent_id = 'a'").run(inference);
  db.close();
  db = openDb(file); // a second open finds the column and changes nothing
  assert.equal(db.prepare("SELECT reports_to FROM agents WHERE id = 'a'").get().reports_to, 'p');
  assert.equal(db.prepare("SELECT artifacts FROM agents WHERE id = 'a'").get().artifacts, artifacts);
  assert.equal(db.prepare("SELECT expires_at FROM agents WHERE id = 'a'").get().expires_at, expiresAt);
  assert.equal(db.prepare("SELECT inference FROM instances WHERE agent_id = 'a'").get().inference, inference);
  assert.equal(db.prepare("SELECT sleep_activity_at FROM agents WHERE id = 'a'").get().sleep_activity_at, activityAt);
  assert.equal(db.prepare("SELECT status_since FROM agents WHERE id = 'a'").get().status_since, activityAt);
  assert.equal(db.prepare("SELECT usage_session FROM instances WHERE agent_id = 'a'").get().usage_session, null);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'sleep_after'").get().value, '24h');
  db.close();
});

// The tables as released before protocol 2 (panes, herdr names, terminal ids, a launcher, plugins).
const PANE_SCHEMA = `
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('person','agent','node','service')),
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_at TEXT
);
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  join_rules TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY REFERENCES principals(id),
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES principals(id),
  ssh_target TEXT,
  versions TEXT NOT NULL DEFAULT '{}',
  plugins TEXT NOT NULL DEFAULT '[]',
  profiles TEXT NOT NULL DEFAULT '[]',
  accepted_spaces TEXT NOT NULL DEFAULT '[]',
  conflicts TEXT NOT NULL DEFAULT '[]',
  connected INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  may_sleep INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  launcher TEXT NOT NULL DEFAULT 'herdr',
  profile TEXT NOT NULL,
  cwd TEXT NOT NULL,
  workspace_label TEXT,
  session_id TEXT,
  resume INTEGER NOT NULL DEFAULT 1,
  relaunch_on_exit INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  tags TEXT NOT NULL DEFAULT '[]',
  artifacts TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  sleep_after TEXT,
  asleep_at TEXT,
  idle_since TEXT,
  sleep_reason TEXT,
  sleep_terminal_id TEXT,
  last_wake_at TEXT,
  sleep_activity_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  expires_at TEXT,
  reports_to TEXT REFERENCES principals(id)
);
CREATE TABLE IF NOT EXISTS instances (
  node_id TEXT NOT NULL REFERENCES nodes(id),
  pane_id TEXT NOT NULL,
  address TEXT NOT NULL,
  workspace_label TEXT,
  cwd TEXT,
  kind TEXT,
  herdr_name TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  session_id TEXT,
  agent_id TEXT REFERENCES agents(id),
  observed_at TEXT NOT NULL,
  links TEXT,
  tokens TEXT,
  inference TEXT,
  PRIMARY KEY (node_id, pane_id)
);
`;

test('migration: a database from before protocol 2 is renamed in place on open, every row and binding kept', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-db-')), 'panes.db');
  let db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.exec(PANE_SCHEMA);
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('p', 'person', 'alice', 'now')").run();
  db.prepare("INSERT INTO spaces (id, name, slug, created_at) VALUES ('s', 'S', 's', 'now')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('n', 'node', 'office', 'now')").run();
  db.prepare(`INSERT INTO nodes (id, name, owner_id, plugins, conflicts) VALUES ('n', 'office', 'p', '["herdr-pane","buzz"]', '[]')`).run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('a', 'agent', 'cio', 'now')").run();
  db.prepare(`INSERT INTO agents (id, space_id, name, kind, node_id, profile, cwd, principal_id, created_at, asleep_at, sleep_terminal_id)
    VALUES ('a', 's', 'cio', 'omp', 'n', 'omp', '/a', 'a', 'now', 'then', 't1')`).run();
  const pane = db.prepare(`INSERT INTO instances (node_id, pane_id, address, cwd, kind, herdr_name, status, session_id, agent_id, observed_at)
    VALUES ('n', ?, ?, '/a', 'omp', ?, 'idle', ?, ?, 'now')`);
  pane.run('w1:p1', JSON.stringify({ herdr_session: 'default', socket_path: '/s', workspace_id: 'w1', pane_id: 'w1:p1', terminal_id: 't1' }), 'cio', 'S1', 'a');
  pane.run('w2:p1', JSON.stringify({ workspace_id: 'w2', pane_id: 'w2:p1', terminal_id: 't2' }), 'stray', null, null);
  pane.run('w3:p1', '{}', null, null, null);
  db.close();

  const columns = (table) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name);
  const shape = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  const check = () => {
    assert.deepEqual(db.prepare('SELECT id, uid, name, agent_id, session_id, cwd, kind, status FROM instances ORDER BY id').all(), [
      { id: 'w1:p1', uid: 't1', name: 'cio', agent_id: 'a', session_id: 'S1', cwd: '/a', kind: 'omp', status: 'idle' },
      { id: 'w2:p1', uid: 't2', name: 'stray', agent_id: null, session_id: null, cwd: '/a', kind: 'omp', status: 'idle' },
      { id: 'w3:p1', uid: null, name: null, agent_id: null, session_id: null, cwd: '/a', kind: 'omp', status: 'idle' }]);
    assert.deepEqual(db.prepare("SELECT name, kind, asleep_at, sleep_uid, retired_cause FROM agents WHERE id = 'a'").get(),
      { name: 'cio', kind: 'omp', asleep_at: 'then', sleep_uid: 't1', retired_cause: null });
    assert.deepEqual(db.prepare("SELECT name, channel_types, host FROM nodes WHERE id = 'n'").get(),
      { name: 'office', channel_types: '["herdr-pane","buzz"]', host: null });
    for (const gone of ['pane_id', 'herdr_name', 'address']) assert.equal(columns('instances').includes(gone), false, gone);
    for (const gone of ['launcher', 'sleep_terminal_id']) assert.equal(columns('agents').includes(gone), false, gone);
    assert.equal(columns('nodes').includes('plugins'), false);
  };
  db = openDb(file);
  check();
  // The migrated tables take what a fresh database takes: the key is (node_id, id), and rows need no address.
  assert.throws(() => db.prepare("INSERT INTO instances (node_id, id, observed_at) VALUES ('n', 'w1:p1', 'now')").run(), /UNIQUE/);
  db.prepare("INSERT INTO instances (node_id, id, uid, observed_at) VALUES ('n', 'w4:p1', 't4', 'now')").run();
  db.prepare("DELETE FROM instances WHERE id = 'w4:p1'").run();
  const migrated = shape();
  db.close();
  db = openDb(file); // a second open changes nothing
  check();
  assert.deepEqual(shape(), migrated);
  assert.deepEqual(columns('instances').sort(), openDb(':memory:').prepare("SELECT name FROM pragma_table_info('instances')").all().map((c) => c.name).sort());
  db.close();
});
