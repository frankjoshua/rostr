'use strict';

// Append-only event log. Every change runs inside tx(); its events are inserted in the
// same SQLite transaction and handed to subscribers only after the commit succeeds.
function eventsModel({ db, now, clock }) {
  const listeners = new Set();
  let pending = [];
  let depth = 0;
  const insert = db.prepare('INSERT INTO events (at, space_id, node_id, agent_id, actor_id, type, data) VALUES (?,?,?,?,?,?,?)');

  function append({ type, actor_id, space_id = null, node_id = null, agent_id = null, data = {} }) {
    if (!depth) throw new Error('append() outside tx()');
    const at = now();
    const seq = Number(insert.run(at, space_id, node_id, agent_id, actor_id, type, JSON.stringify(data)).lastInsertRowid);
    const event = { seq, at, space_id, node_id, agent_id, actor_id, type, data };
    pending.push(event);
    return event;
  }

  function tx(fn) {
    if (depth) return fn(); // nested call joins the outer transaction
    depth += 1;
    let result;
    try {
      result = db.transaction(fn)();
    } catch (e) {
      pending = [];
      throw e;
    } finally {
      depth -= 1;
    }
    const committed = pending;
    pending = [];
    for (const event of committed) {
      for (const listener of listeners) {
        try { listener(event); } catch (e) { console.error('event listener failed', e); }
      }
    }
    return result;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  const rowToEvent = (r) => ({ ...r, data: JSON.parse(r.data) });

  // Raw page of the log in seq order; visibility is applied by the caller (nodes.visibleEvents).
  function eventsAfter(since = 0, { space_id = null, agent_id = null, limit = 500 } = {}) {
    return db.prepare(`SELECT * FROM events WHERE seq > ?
      AND (? IS NULL OR space_id = ?) AND (? IS NULL OR agent_id = ?) ORDER BY seq LIMIT ?`)
      .all(since, space_id, space_id, agent_id, agent_id, limit).map(rowToEvent);
  }

  // Retention: drop events older than `days` (ROSTR_EVENT_RETENTION_DAYS). Returns rows deleted.
  function pruneEvents(days) {
    const cutoff = new Date(clock() - days * 86_400_000).toISOString();
    return db.prepare('DELETE FROM events WHERE at < ?').run(cutoff).changes;
  }

  return { append, tx, subscribe, eventsAfter, pruneEvents };
}

module.exports = { eventsModel };
