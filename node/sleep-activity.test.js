'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sessionMtime, observeSessionActivity, processTree, hasLiveJobs } = require('./sleep-activity');

const row = (pid, parent, state, cmd) => `${pid} ${parent} ${state} ${cmd}\n`;
const omp = row(200, 100, 'S+', '/usr/bin/omp');
const helpers = row(210, 200, 'S', '/usr/bin/omp __omp_worker_js_eval_process')
  + row(215, 200, 'S', '/proc/self/exe __omp_worker_js_eval_process')
  + row(220, 200, 'Sl', '/usr/bin/python3.12 -u /tmp/omp-python-runner-1000-h4sh/runner-abc123.py');
const snapshot = (stdout) => processTree(() => ({ status: 0, stdout }));

test('live children in any process group veto sleep; only exact permanent helper invocations are exempt', () => {
  assert.equal(hasLiveJobs(snapshot(omp + helpers + row(230, 200, 'Z', '[make] <defunct>') + row(240, 100, 'S', 'sleep 60')), 200), false);
  assert.equal(hasLiveJobs(snapshot(omp + helpers + row(231, 200, 'Ss', 'make big-target')), 200), true);
  assert.equal(hasLiveJobs(snapshot(omp + helpers + row(232, 220, 'Ss', 'make helper-job')), 200), true);
  assert.equal(hasLiveJobs(snapshot(omp + row(233, 200, 'S', 'make __omp_worker_js_eval_process')), 200), true);
  assert.equal(hasLiveJobs(snapshot(omp + helpers + row(234, 215, 'Ss', 'make eval-job')), 200), true);
  assert.equal(hasLiveJobs(snapshot(omp + row(235, 200, 'S', '/proc/self/exe __omp_worker_js_eval_process other')), 200), true);
  assert.equal(hasLiveJobs(snapshot(omp), 999), true);
  assert.equal(hasLiveJobs(snapshot('malformed'), 200), true);
});

test('only the bound omp journal is reported and a future file mtime cannot overrun the node clock', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-activity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = path.join(dir, 'journal.jsonl');
  const now = 10_000;
  fs.writeFileSync(session, 'journal\n');
  fs.utimesSync(session, 2, 3);
  const panes = [
    { pane_id: 'w1:p1', kind: 'omp', session_id: session },
    { pane_id: 'w2:p1', kind: 'omp', session_id: session },
    { pane_id: 'w3:p1', kind: 'omp', session_id: `${session}-another` },
  ];
  const desired = ['a', 'b'].map((id) => ({ id, kind: 'omp', session_id: session }));
  observeSessionActivity(panes, { a: { pane_id: 'w1:p1' }, b: { pane_id: 'w3:p1' } }, desired, now);
  assert.deepEqual(panes.map((p) => p.session_mtime), [new Date(3000).toISOString(), undefined, undefined]);
  fs.utimesSync(session, 2, 20);
  assert.equal(sessionMtime(session, now), new Date(now).toISOString());
  assert.equal(sessionMtime(dir, now), null);
});
