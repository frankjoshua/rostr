const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  for (const col of ['sleep_after', 'asleep_at', 'idle_since', 'sleep_reason', 'sleep_terminal_id', 'last_wake_at', 'sleep_activity_at']) {
    db.exec(`ALTER TABLE agents DROP COLUMN ${col}`);
  }
  db.exec('DROP TABLE settings');
  db.exec('ALTER TABLE instances DROP COLUMN links');
  db.exec('ALTER TABLE instances DROP COLUMN inference');
  db.exec('ALTER TABLE nodes DROP COLUMN may_sleep');
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('p', 'person', 'alice', 'now')").run();
  db.prepare("INSERT INTO spaces (id, name, slug, created_at) VALUES ('s', 'S', 's', 'now')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('n', 'node', 'office', 'now')").run();
  db.prepare("INSERT INTO nodes (id, name, owner_id) VALUES ('n', 'office', 'p')").run();
  db.prepare("INSERT INTO principals (id, type, name, created_at) VALUES ('a', 'agent', 'cio', 'now')").run();
  db.prepare(`INSERT INTO agents (id, space_id, name, kind, node_id, profile, cwd, principal_id, created_at)
    VALUES ('a', 's', 'cio', 'omp', 'n', 'omp', '/a', 'a', 'now')`).run();
  db.prepare("INSERT INTO instances (node_id, pane_id, address, agent_id, session_id, observed_at) VALUES ('n', 'w1:p1', '{}', 'a', 'S1', 'now')").run();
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
  assert.deepEqual(db.prepare(`SELECT sleep_after, asleep_at, idle_since, sleep_reason, sleep_terminal_id, last_wake_at, sleep_activity_at
    FROM agents WHERE id = 'a'`).get(), {
    sleep_after: null, asleep_at: null, idle_since: null, sleep_reason: null, sleep_terminal_id: null, last_wake_at: null, sleep_activity_at: activityAt,
  });
  db.prepare("INSERT INTO settings (key, value) VALUES ('sleep_after', '24h')").run();
  db.prepare('DELETE FROM events').run();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM pragma_table_info('instances') WHERE name = 'links'").get().n, 1);
  assert.equal(db.prepare("SELECT may_sleep FROM nodes WHERE id = 'n'").get().may_sleep, 0);
  assert.deepEqual(db.prepare("SELECT pane_id, session_id, inference FROM instances WHERE agent_id = 'a'").get(),
    { pane_id: 'w1:p1', session_id: 'S1', inference: null });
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
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'sleep_after'").get().value, '24h');
  db.close();
});
