'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The sleep screen (node/sleep-screen.js): the program a terminal host runs in a sleeping agent's place. Running
// screens are recognised by this path and their first arguments (desired.json, agent id, asleep_at): moving the
// file, or a node's state directory, orphans every agent asleep at that moment.
const SCREEN = require.resolve('./sleep-screen');
const SCREEN_TITLE = 'rostr-sleep:';
const WAKE_REASONS = new Set(['input', 'activity', 'policy_changed']);
const wakePath = (desiredPath, id) => path.join(path.dirname(desiredPath), `wake-${id}.json`);
// Which instances show rostr's sleep screen, from what the host found (host.screens(): {[instance id]: {agent_id,
// asleep_at} | 'unverified'}): a screen counts for an agent of this node that is asleep since that very moment (or
// was woken and has not left its screen yet), in the instance it is bound to (by uid when there is one; a sleeping
// agent's own sleep_uid when the binding is lost). Such an instance is no agent the host detects: kind, name and
// session are cleared and its status is `asleep`. `unverified`: what runs there could not be proven this pass.
function markAsleep(instances, marks, bindings, desired) {
  const agents = new Map(desired.agents.filter((a) => a.asleep_at || a.last_wake_at).map((a) => [a.id, a]));
  for (const inst of instances) {
    const mark = marks[inst.id];
    if (!mark) continue;
    if (mark === 'unverified') { inst.unverified = true; continue; }
    const agent = agents.get(mark.agent_id);
    if (!agent || (agent.asleep_at && mark.asleep_at !== agent.asleep_at)) continue;
    const binding = bindings[agent.id] || desired.bindings?.[agent.id];
    const uid = binding?.uid || agent.sleep_uid;
    if (uid ? inst.uid !== uid : inst.id !== binding?.instance_id) continue;
    Object.assign(inst, { kind: null, name: null, status: 'asleep', session_id: null,
      asleep: { agent_id: agent.id, asleep_at: mark.asleep_at } });
  }
}
// Whether any agent's screen could be there at all: without one asleep or just woken, hosts are not asked.
const anyAsleep = (desired) => desired.agents.some((a) => a.asleep_at || a.last_wake_at);

// The PTY process and the loop have independent lifetimes. Keep a wake until desired echoes it;
// no server request or loop process is needed before the screen can exec omp.
function writeWake(desiredPath, id, asleepAt, reason, wokeAt = new Date().toISOString()) {
  const wake = { asleep_at: asleepAt, woke_at: wokeAt, reason };
  const file = wakePath(desiredPath, id);
  const tmp = `${file}.${process.pid}.tmp`;
  const dir = fs.openSync(path.dirname(file), 'r');
  try {
    fs.writeFileSync(tmp, JSON.stringify(wake), { mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
    fs.rmSync(tmp, { force: true });
  }
  return wake;
}

function readWakes(desiredPath, agents) {
  const asleep = new Map(agents.filter((a) => a.asleep_at).map((a) => [a.id, a.asleep_at]));
  const wakes = {};
  for (const file of fs.readdirSync(path.dirname(desiredPath))) {
    const id = /^wake-([\da-f-]{36})\.json$/.exec(file)?.[1];
    if (!id) continue;
    const filePath = wakePath(desiredPath, id);
    let wake;
    try {
      wake = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') continue; // failed exec may retract a marker concurrently
      throw e;
    }
    const reason = wake.reason ?? 'input'; // before markers included a reason
    if (asleep.has(id) && wake.asleep_at === asleep.get(id) && Number.isFinite(Date.parse(wake.woke_at))
      && WAKE_REASONS.has(reason)) wakes[id] = { ...wake, reason };
    else fs.rmSync(filePath, { force: true });
  }
  return wakes;
}

module.exports = { SCREEN, SCREEN_TITLE, markAsleep, anyAsleep, wakePath, writeWake, readWakes };
