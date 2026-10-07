'use strict';
const { eventsModel } = require('./events');
const { accessModel } = require('./access');
const { agentsModel } = require('./agents');
const { nodesModel } = require('./nodes');
const { usageModel } = require('./usage');

// One model object over one database. Parts share `ctx`; `m` is filled as parts are added,
// so a part may call another part's functions at call time.
function createModel(db, { clock = Date.now } = {}) {
  const m = {};
  const ctx = { db, clock, now: () => new Date(clock()).toISOString(), m };
  Object.assign(m, eventsModel(ctx), accessModel(ctx), agentsModel(ctx), nodesModel(ctx), usageModel(ctx));
  return m;
}

module.exports = { createModel };
