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

  // Raw page of the log after `since`, oldest first (newest first with `desc`); visibility is applied by the caller
  // (nodes.visibleEvents). Only the filters that are set reach the SQL: `(? IS NULL OR …)` would hide their indexes.
  function eventsAfter(since = 0, { before = null, space_id = null, agent_id = null, limit = 500, desc = false } = {}) {
    const where = ['seq > ?'];
    const args = [since];
    if (before != null) { where.push('seq < ?'); args.push(before); }
    if (space_id != null) { where.push('space_id = ?'); args.push(space_id); }
    if (agent_id != null) { where.push('agent_id = ?'); args.push(agent_id); }
    return db.prepare(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY seq${desc ? ' DESC' : ''} LIMIT ?`)
      .all(...args, limit).map(rowToEvent);
  }

  // Retention: drop events older than `days` (ROSTR_EVENT_RETENTION_DAYS). Returns rows deleted.
  function pruneEvents(days) {
    const cutoff = new Date(clock() - days * 86_400_000).toISOString();
    return db.prepare('DELETE FROM events WHERE at < ?').run(cutoff).changes;
  }

  return { append, tx, subscribe, eventsAfter, pruneEvents };
}

module.exports = { eventsModel };
