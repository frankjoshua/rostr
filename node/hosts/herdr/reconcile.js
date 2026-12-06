'use strict';
// herdr workspace action "rostr: reconcile now": a pass right away (SIGUSR1), or start the loop if none runs.
const { startSessionLoop } = require('./startup');

startSessionLoop({ replace: false }).then((r) => {
  if (r.skipped) return console.log(`rostr: ${r.skipped}`);
  if (!r.running) return console.log(`rostr loop was not running; started (pid ${r.pid})`);
  process.kill(r.pid, 'SIGUSR1');
  console.log(`rostr: reconcile pass requested (pid ${r.pid})`);
}, (e) => { console.error(`rostr: ${e.message}`); process.exit(1); });
