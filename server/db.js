'use strict';
const Database = require('better-sqlite3');

// Registry resources and the event log. JSON columns are TEXT holding JSON.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('person','agent','node','service')),
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_at TEXT
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  claims TEXT,
  scope TEXT CHECK (scope IS NULL OR scope IN ('viewer','member','operator','owner')),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS credentials_principal ON credentials(principal_id);
CREATE TABLE IF NOT EXISTS preferences (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  app TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (principal_id, app)
);
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  join_rules TEXT NOT NULL DEFAULT '{}',
  sleep_after TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('principal','claim')),
  subject TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer','member','operator','owner')),
  object_type TEXT NOT NULL CHECK (object_type IN ('space','agent','tag','node')),
  object TEXT NOT NULL,
  expires_at TEXT,
  issued_by TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS grants_subject ON grants(subject_type, subject);
CREATE INDEX IF NOT EXISTS grants_object ON grants(object_type, object);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY REFERENCES principals(id),
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES principals(id),
  ssh_target TEXT,
  versions TEXT NOT NULL DEFAULT '{}',
  channel_types TEXT NOT NULL DEFAULT '[]',
  host TEXT,
  profiles TEXT NOT NULL DEFAULT '[]',
  accepted_spaces TEXT NOT NULL DEFAULT '[]',
  conflicts TEXT NOT NULL DEFAULT '[]',
  binding_revision INTEGER NOT NULL DEFAULT 0,
  reported INTEGER NOT NULL DEFAULT 0,
  connected INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  may_sleep INTEGER NOT NULL DEFAULT 0,
  limits TEXT
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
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
  sleep_uid TEXT,
  last_wake_at TEXT,
  sleep_activity_at TEXT,
  status_since TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  retired_cause TEXT,
  expires_at TEXT,
  reports_to TEXT REFERENCES principals(id)
);
CREATE INDEX IF NOT EXISTS agents_node ON agents(node_id);
CREATE INDEX IF NOT EXISTS agents_space ON agents(space_id);
CREATE INDEX IF NOT EXISTS agents_name ON agents(name);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  authority TEXT NOT NULL,
  enabled INTEGER CHECK (enabled IS NULL OR enabled IN (0,1)),
  definition TEXT NOT NULL,
  execution TEXT NOT NULL,
  observation TEXT,
  metadata TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES principals(id),
  updated_by TEXT NOT NULL REFERENCES principals(id),
  UNIQUE (space_id, source_kind, authority, source_key)
);
CREATE INDEX IF NOT EXISTS schedules_space ON schedules(space_id);
CREATE TABLE IF NOT EXISTS schedule_agents (
  schedule_id TEXT NOT NULL REFERENCES schedules(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  ord INTEGER NOT NULL,
  PRIMARY KEY (schedule_id, agent_id)
);
CREATE INDEX IF NOT EXISTS schedule_agents_agent ON schedule_agents(agent_id);
CREATE TABLE IF NOT EXISTS instances (
  node_id TEXT NOT NULL REFERENCES nodes(id),
  id TEXT NOT NULL,
  uid TEXT,
  workspace_label TEXT,
  cwd TEXT,
  kind TEXT,
  name TEXT,
  profile TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  session_id TEXT,
  agent_id TEXT REFERENCES agents(id),
  released INTEGER NOT NULL DEFAULT 0,
  observed_at TEXT NOT NULL,
  usage_session TEXT,
  links TEXT,
  tokens TEXT,
  inference TEXT,
  PRIMARY KEY (node_id, id)
);
CREATE INDEX IF NOT EXISTS instances_agent ON instances(agent_id);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  type TEXT NOT NULL,
  config TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('configured','observed')),
  node_id TEXT REFERENCES nodes(id),
  state TEXT NOT NULL CHECK ((source = 'configured' AND state IN ('pending','attached','detached','failed'))
    OR (source = 'observed' AND state IN ('ok','gone'))),
  detail TEXT NOT NULL DEFAULT '{}',
  ord INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT,
  changed_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS channels_agent ON channels(agent_id);
CREATE INDEX IF NOT EXISTS channels_node ON channels(node_id, source);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  space_id TEXT,
  node_id TEXT,
  agent_id TEXT,
  actor_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE INDEX IF NOT EXISTS events_agent ON events(agent_id, seq);
CREATE INDEX IF NOT EXISTS events_space ON events(space_id, seq);
-- The highest result seq recorded per node: a node resends results it could not confirm, so a report's
-- results are idempotent (spec §8.2).
CREATE TABLE IF NOT EXISTS report_cursors (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id),
  result_seq INTEGER NOT NULL
);
-- Token usage bucket totals as nodes report them; a report replaces a bucket. name and model are '' for none
-- (they are key columns). hour is the UTC hour start, ISO with Z.
CREATE TABLE IF NOT EXISTS usage (
  node_id TEXT NOT NULL REFERENCES nodes(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('main','advisor','subagent','helper')),
  name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  hour TEXT NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  reasoning INTEGER NOT NULL,
  cost REAL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, session, role, name, model, hour)
);
CREATE INDEX IF NOT EXISTS usage_hour ON usage(hour);
`;

// Columns renamed after a release (protocol 2: instances, not panes), renamed in place on open so every row stays.
const RENAMED_COLUMNS = [['nodes', 'plugins', 'channel_types'], ['agents', 'sleep_terminal_id', 'sleep_uid'],
  ['instances', 'pane_id', 'id'], ['instances', 'herdr_name', 'name']];
// Columns dropped after a release, once the added columns that read them are filled.
const DROPPED_COLUMNS = [['instances', 'address'], ['agents', 'launcher']];

// Columns added after a release: CREATE TABLE IF NOT EXISTS leaves an older table as it was, so each is
// added on open when missing. Nullable or with a constant default: SQLite allows that ALTER with foreign keys on.
const ADDED_COLUMNS = [['agents', 'reports_to', 'TEXT REFERENCES principals(id)'], ['instances', 'links', 'TEXT'], ['instances', 'tokens', 'TEXT'],
  ['agents', 'artifacts', "TEXT NOT NULL DEFAULT '[]'"],
  ['agents', 'expires_at', 'TEXT'],
  ['instances', 'inference', 'TEXT'],
  ['instances', 'usage_session', 'TEXT'],
  ['agents', 'status_since', 'TEXT', `UPDATE agents SET status_since = (
    SELECT at FROM events WHERE agent_id = agents.id AND (
      type IN ('status_changed', 'agent_restored')
      OR (type = 'agent_changed' AND (json_type(data, '$.changes.node_id') IS NOT NULL
        OR (json_type(data, '$.changes.enabled') IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM instances WHERE agent_id = agents.id AND node_id = agents.node_id))))
    ) ORDER BY seq DESC LIMIT 1) WHERE retired_at IS NULL`],
  ['agents', 'sleep_after', 'TEXT'],
  ['agents', 'asleep_at', 'TEXT'],
  ['agents', 'idle_since', 'TEXT'],
  ['agents', 'sleep_reason', 'TEXT'],
  ['agents', 'sleep_uid', 'TEXT'],
  ['agents', 'last_wake_at', 'TEXT'],
  ['agents', 'sleep_activity_at', 'TEXT', `UPDATE agents SET sleep_activity_at = (
    SELECT at FROM events WHERE agent_id = agents.id AND type = 'status_changed' AND (
      'working' IN (json_extract(data, '$.old'), json_extract(data, '$.new'))
      OR (json_extract(data, '$.old') IN ('idle', 'working', 'blocked', 'done')
        AND json_extract(data, '$.new') IN ('idle', 'working', 'blocked', 'done')))
    ORDER BY seq DESC LIMIT 1)`],
  ['nodes', 'may_sleep', 'INTEGER NOT NULL DEFAULT 0'],
  ['nodes', 'host', 'TEXT'],
  ['agents', 'retired_cause', 'TEXT'],
  ['instances', 'profile', 'TEXT'],
  // Only a table from before protocol 2 lacks uid, and it still has address here.
  ['instances', 'uid', 'TEXT', "UPDATE instances SET uid = json_extract(address, '$.terminal_id') WHERE json_type(address, '$.terminal_id') = 'text'"],
  ['spaces', 'sleep_after', 'TEXT'],
  ['nodes', 'binding_revision', 'INTEGER NOT NULL DEFAULT 0'],
  ['nodes', 'reported', 'INTEGER NOT NULL DEFAULT 0'],
  ['nodes', 'limits', 'TEXT'],
  ['instances', 'released', 'INTEGER NOT NULL DEFAULT 0']];

function openDb(path = ':memory:') {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  const has = (table, column) => db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
  for (const [table, from, to] of RENAMED_COLUMNS) {
    if (has(table, from) && !has(table, to)) db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
  }
  for (const [table, column, type, backfill] of ADDED_COLUMNS) {
    if (has(table, column)) continue;
    db.transaction(() => {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      if (backfill) db.exec(backfill);
    })();
  }
  for (const [table, column] of DROPPED_COLUMNS) if (has(table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  return db;
}

module.exports = { openDb };
