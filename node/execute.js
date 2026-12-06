'use strict';
const { setImmediate: yieldToIO } = require('node:timers/promises');
const { isExpired } = require('../shared/reconcile');

const DETECT_WAIT_MS = 90_000, DETECT_POLL_MS = 3_000;    // spec §6.5: wait ≤ 90 s for detection
const BACKOFF_BASE_MS = 30_000, BACKOFF_MAX_MS = 600_000; // spec §6.5: exponential, max 10 min
const HOLD_MS = 20_000; // an agent that quit in an instance left open: time for a person to restart it there

// Execute reconcile's actions in order. The engine's own (bind, unbind, hold, release, record_session, what an
// expiry must verify) happen here; the rest is asked of the host, whose methods do the thing and say what happened
// (spec §4). The books are kept here, never in a host: bindings, backoff, sessions, results.
// ctx: { host, snapshot, observe, desired, bindings, backoff, getAgent, clock, sleep, waitMs, pollMs, holdMs, log,
//   beforeExpire, recordWake, persistDesired, channelsDetached, sleepAfter }.
// snapshot: what host.observe() returned for this pass (raw, not exit-adjusted). observe(): the instances as the
// engine sees them now (the host's, with the sleep screens among them told apart); the host's own when not given.
// backoff: {[agentId]: {until, fails, held?, instance_id?, expiring?}}; instance_id is where a launch the host never
// detected left its program running.
// Returns bindings, backoff, sessions, results and sleep-abort wake requests.
async function execute(actions, ctx) {
  const {
    host, clock = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
    waitMs = DETECT_WAIT_MS, pollMs = DETECT_POLL_MS, holdMs = HOLD_MS,
  } = ctx;
  const out = { bindings: { ...ctx.bindings }, backoff: { ...ctx.backoff }, sessions: [], results: [], wakeRequests: [] };
  const sessionOf = new Map((ctx.desired || []).map((d) => [d.id, d.session_id ?? null]));
  const desiredById = new Map((ctx.desired || []).map((d) => [d.id, d]));
  const current = (id) => (ctx.getAgent ? ctx.getAgent(id) : desiredById.get(id));
  const result = (agent_id, type, detail) => out.results.push({ agent_id, type, detail });
  // What a host's method may read and ask of the engine while it works.
  const pass = {
    snapshot: ctx.snapshot,
    agent: current,                       // the agent's desired row now; undefined once it left desired
    expired: (row) => isExpired(row, clock()),
    bindings: () => out.bindings,         // as bound so far in this pass
    backoff: (id) => out.backoff[id],
    clock, sleep, log, waitMs, pollMs,
    // close only: after the host's own checks, right before the step that cannot be undone. The reason is on disk
    // first: a crash or an offline report must never turn this into a hand-close retirement, which would bypass
    // the server's exact expiry validation.
    closing: (a) => {
      out.backoff[a.id] = { ...out.backoff[a.id], expiring: { expires_at: a.expires_at, instance_id: a.instance_id } };
      ctx.beforeExpire?.(out.backoff);
    },
    // sleep only
    sleepAfter: () => ctx.sleepAfter(),
    channelsDetached: (id, instance) => ctx.channelsDetached(id, instance),
    persistDesired: () => ctx.persistDesired(),
    scratch: {},                          // the host's own for this pass (what it placed where)
  };

  for (const a of actions) {
    // A host's synchronous commands must not starve its event subscription or the server link.
    await yieldToIO();
    try {
      const agent = current(a.id);
      if (a.type !== 'expire' && (ctx.getAgent && !agent || agent && isExpired(agent, clock()))) continue;
      if (a.type === 'unbind') delete out.bindings[a.id];
      else if (a.type === 'hold') {
        const b = out.backoff[a.id];
        out.backoff[a.id] = { ...b, until: Math.max(b?.until || 0, clock() + holdMs), fails: b?.fails || 0, held: true };
      } else if (a.type === 'release') delete out.backoff[a.id];
      else if (a.type === 'bind') {
        const uid = ctx.snapshot.instances.find((p) => p.id === a.instance_id)?.uid;
        out.bindings[a.id] = { instance_id: a.instance_id, ...(uid && { uid }) };
      }
      else if (a.type === 'record_session') out.sessions.push({ agent_id: a.id, session_id: a.session_id });
      else if (a.type === 'rename') {
        const r = await host.rename(a, pass);
        result(a.id, 'renamed', { instance_id: a.instance_id, name: r.name, ...(r.name !== a.name && { wanted: a.name, reason: r.reason }) });
      } else if (a.type === 'relabel') {
        await host.relabel(a, pass);
        result(a.id, 'relabeled', { workspace_id: a.workspace_id, label: a.label });
      } else if (a.type === 'launch') launched(a, await host.launch(a, pass));
      else if (a.type === 'sleep') await sleepAgent(a, agent);
      else if (a.type === 'wake') launched(a, (await host.wake(a, pass))?.launched);
      else if (a.type === 'expire') await expire(a);
    } catch (e) {
      if (a.type === 'launch') fail(a, null, e.message);
      else if (a.type === 'expire') {
        log(`expire ${a.id} failed: ${e.message}`);
        result(a.id, 'expire_failed', { expires_at: a.expires_at, instance_id: a.instance_id, error: e.message });
      } else log(`${a.type} ${a.id} failed: ${e.message}`); // the host refused a rename/relabel; the next pass retries
    }
  }
  return out;

  // What a launch came to (host.launch, or the launch a sleep or wake ended in): undefined (nothing was started),
  // { failed, instance_id?, running? }, or { instance_id, workspace_id, name, session_id, fresh? }.
  function launched(a, r) {
    if (!r) return;
    if (r.failed) { fail(a, r.instance_id ?? null, r.failed, r.running); return; }
    const known = sessionOf.get(a.id) ?? null;
    const tail = a.resume_args ?? [];
    // resumed: a recorded session. continued: no session recorded, so the newest one in the folder, if
    // any; rostr cannot tell a continue from a fresh start, so it reports `launched` with `continued`.
    // fresh: the resume or continue exited at once and the agent was started without it.
    const resumed = tail.length > 0 && known != null && !r.fresh;
    const continued = tail.length > 0 && known == null && !r.fresh;
    out.bindings[a.id] = { instance_id: r.instance_id };
    delete out.backoff[a.id];
    if (r.session_id && r.session_id !== known) out.sessions.push({ agent_id: a.id, session_id: r.session_id });
    // detail never carries argv or env: profiles never leave the computer
    result(a.id, resumed ? 'resumed' : 'launched', {
      instance_id: r.instance_id, workspace_id: r.workspace_id, name: r.name,
      ...(resumed && { session_changed: r.session_id != null && r.session_id !== known }),
      ...(continued && { continued: true }),
      ...(r.fresh && { resume_failed: known ?? tail.join(' ') }),
    });
  }

  // running: the program was started in instance_id and may still run there.
  function fail(a, instance_id, error, running = false) {
    const fails = (out.backoff[a.id]?.fails || 0) + 1;
    const until = clock() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (fails - 1));
    out.backoff[a.id] = { until, fails, ...(running && { instance_id }) };
    delete out.bindings[a.id];
    result(a.id, 'launch_failed', { instance_id, error, retry_at: new Date(until).toISOString() });
  }

  // host.sleep: { instance_id, uid } (the sleep screen runs there now), { launched } (the agent woke meanwhile and
  // was started again), { aborted: reason } (it must not sleep after all: the server is told to wake it), or
  // undefined (nothing to do).
  async function sleepAgent(a, agent) {
    if (!agent || agent.asleep_at !== a.asleep_at || agent.cwd !== a.cwd) return;
    const r = await host.sleep(a, agent, pass);
    if (r?.aborted) {
      const wake = ctx.recordWake(a.id, a.asleep_at, r.aborted);
      out.wakeRequests.push({ agent_id: a.id, asleep_at: wake.asleep_at, reason: wake.reason });
    } else if (r?.launched) launched(a, r.launched);
    else if (r?.instance_id) {
      out.bindings[a.id] = { instance_id: r.instance_id, uid: r.uid };
      delete out.backoff[a.id];
    }
  }

  // Expiry is permission to stop one agent: the deadline still stands, and what the host shows now is still that
  // agent's instance and no one else's. A host that cannot close leaves the instance as it is; the agent keeps its
  // binding until the server retires it, so the instance is let go instead of registered again.
  async function expire(a) {
    const agent = current(a.id);
    if (ctx.getAgent && !agent || agent && (agent.expires_at !== a.expires_at || !isExpired(agent, clock()))) return;
    if (a.error) throw new Error(a.error);
    if (a.instance_id !== null && host.close) {
      // Looked at as the pass looked when it planned this: an instance that shows the agent's sleep screen is no
      // agent, whatever the host still says ran there.
      const fresh = ctx.observe ? await ctx.observe() : (await host.observe()).instances;
      const inst = fresh.find((p) => p.id === a.instance_id);
      if (inst) {
        const identity = a.identity;
        const sameUid = identity.uid && identity.uid === inst.uid;
        const sameSession = identity.session_id && identity.session_id === inst.session_id;
        if (inst.cwd !== identity.cwd || (identity.uid && !sameUid)
          || (inst.kind ? inst.kind !== identity.kind || inst.name !== identity.name
            || (identity.session_id ? !sameSession : !sameUid) : !sameUid)) {
          throw new Error(`instance ${a.instance_id} no longer has the expired agent's identity`);
        }
        if (identity.session_id && fresh.filter((p) => p.kind === identity.kind && p.session_id === identity.session_id).length > 1) {
          throw new Error('its session is now present in several instances');
        }
        if (Object.entries(out.bindings).some(([id, b]) => id !== a.id && b.instance_id === a.instance_id)) {
          throw new Error(`instance ${a.instance_id} is bound to another agent`);
        }
        await host.close(a, inst, pass);
      }
    }
    if (host.close) delete out.bindings[a.id];
    result(a.id, 'expired', { expires_at: a.expires_at, instance_id: a.instance_id });
  }
}

module.exports = { execute };
