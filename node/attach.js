'use strict';
const { CHANNEL_TYPES, getChannelType } = require('./channels');
const OBSERVERS = Object.values(CHANNEL_TYPES).filter((t) => t.observe);

const sameConfig = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const OFF_REASON = 'turned off by hand';

// spec §6.3 step 5, pure: what to attach (after a status check), what to detach, what to look at, and the
// report items that need no plug-in I/O. desired: raw desired rows (each with channels [{id, type, config,
// ord}]); bindings: {[agentId]: {pane_id}}; observedById: Map pane_id → raw observed pane; attachments:
// attachments.json {[channelId]: {agent_id, pane_id, type, config}}; refused: Set of agent ids this node will
// not run.
//
// Changes made by hand in herdr (spec §6.3: the client changes what should be only from a deliberate action
// it saw while herdr ran): watched = channel ids this run of the client saw attached; a watched channel whose
// attachment the plug-in says was stopped by hand, on the same pane with its agent still in it, is turned off
// (turnedOff = turned-off.json {[channelId]: {agent_id, type}}, kept until desired no longer has the channel).
// observers = channel types with observe(): a running agent with no configured channel of such a type gets
// its pane looked at; what is found there is added.
function planAttachments({ desired, bindings, observedById, attachments, refused, watched = new Set(), turnedOff = {},
  getType = getChannelType, observers = OBSERVERS }) {
  const keep = {}, attach = [], detach = [], report = [], observe = [], changes = [], stillOff = {};
  const wanted = new Set();
  // Detach a record on the pane it was attached to. A record whose type has no plug-in here is just forgotten.
  // record: what to keep if the detach fails, so the next pass tries again; null when the pane is gone from
  // herdr (nothing is left there to detach from).
  const drop = (id, agent, config) => {
    const rec = attachments[id];
    if (rec && getType(rec.type)) {
      detach.push({ channel_id: id, type: rec.type, agent_id: rec.agent_id, pane_id: rec.pane_id, agent, config,
        record: observedById.has(rec.pane_id) ? rec : null });
    }
  };

  for (const agent of desired) {
    const paneId = bindings[agent.id]?.pane_id;
    const instance = paneId ? observedById.get(paneId) : undefined;
    // a bound pane without an agent kind dropped back to its shell: the agent exited
    const running = agent.enabled && !refused.has(agent.id) && Boolean(instance?.kind);
    for (const ch of agent.channels || []) {
      wanted.add(ch.id);
      const type = getType(ch.type);
      let reason = null;
      if (!type) reason = `no plug-in "${ch.type}" on this node`;
      else try { type.validate(ch.config); } catch (e) { reason = e.message || String(e); }
      const base = { channel_id: ch.id, type: ch.type, config: ch.config, valid: !reason };
      if (turnedOff[ch.id]) {
        // turned off by hand; the server has not removed it yet: stay off and say so again
        stillOff[ch.id] = turnedOff[ch.id];
        changes.push({ op: 'remove', agent_id: agent.id, channel_id: ch.id });
        report.push({ ...base, state: 'detached', reason: OFF_REASON });
      } else if (!running) {
        report.push({ ...base, state: 'detached', reason: 'agent not running' });
        drop(ch.id, agent, ch.config);
      } else if (reason) {
        report.push({ ...base, state: 'failed', reason });
        drop(ch.id, agent, ch.config);
      } else {
        const rec = attachments[ch.id];
        const same = rec && rec.pane_id === paneId && rec.type === ch.type && sameConfig(rec.config, ch.config);
        if (same) keep[ch.id] = rec;
        else drop(ch.id, agent, ch.config); // another pane, type or config: the old attachment goes first
        attach.push({ channel_id: ch.id, type: ch.type, config: ch.config, agent, instance, herdrName: instance.agent_name ?? null,
          handCheck: Boolean(same && watched.has(ch.id)) });
      }
    }
    if (running) {
      const configuredTypes = new Set((agent.channels || []).map((c) => c.type));
      for (const t of observers) if (!configuredTypes.has(t.id)) observe.push({ type: t.id, agent, instance, herdrName: instance.agent_name ?? null });
    }
  }
  // channel removed, or its agent retired or moved to another node
  for (const id of Object.keys(attachments)) if (!wanted.has(id)) drop(id, null, null);
  return { keep, attach, detach, report, observe, changes, turnedOff: stillOff };
}

// The I/O half: detach; for each attach item, a hand-stop check (watched only), then status → attach; then
// observe. Returns the new attachments.json and turned-off.json, the channel ids now attached (the next run's
// watched), report.channels items for every configured channel the plan saw, and report.channel_changes.
// settings = cfg.channels. A plug-in's detach throws when it could not detach: that attachment is still there, so
// its record stays, nothing is attached over it and its pane is not looked at (what is on it is rostr's own, not a
// hand attach).
function runAttachments(plan, { settings = {}, node, sys, log = () => {}, getType = getChannelType }) {
  const ctxFor = (x) => ({
    agent: x.agent ?? null, instance: x.instance ?? { pane_id: x.pane_id ?? null }, herdrName: x.herdrName ?? null,
    config: x.config ?? null, settings: settings[x.type] || {}, node, sys,
  });
  const attachments = { ...plan.keep }, turnedOff = { ...plan.turnedOff }, report = [], changes = [...plan.changes], watched = new Set();
  const item = (x, state, reason, valid) => {
    let display = null;
    if (valid) {
      try { display = getType(x.type).display(x.config, ctxFor(x)); } catch (e) { log(`display ${x.type} channel ${x.channel_id} failed: ${e.message}`); }
    }
    report.push({ channel_id: x.channel_id, source: 'configured', state, detail: { ...(display && { display }), ...(reason && { reason }) } });
  };

  const stuck = new Set(); // `<type> <pane>` where a detach failed
  const failedChannels = new Set();
  for (const d of plan.detach) {
    try {
      getType(d.type).detach?.(ctxFor(d));
      log(`detached ${d.type} channel ${d.channel_id} from ${d.pane_id}`);
    } catch (e) {
      log(`detach ${d.type} channel ${d.channel_id} from ${d.pane_id} failed: ${e.message}`);
      if (d.record) { attachments[d.channel_id] = d.record; stuck.add(`${d.type} ${d.pane_id}`); failedChannels.add(d.channel_id); }
    }
  }
  for (const a of plan.attach) {
    const type = getType(a.type), ctx = ctxFor(a);
    if (failedChannels.has(a.channel_id) || stuck.has(`${a.type} ${a.instance.pane_id}`)) { item(a, 'failed', 'the previous attachment could not be detached', true); continue; }
    if (a.handCheck && type.stoppedByHand?.(ctx)) {
      delete attachments[a.channel_id];
      turnedOff[a.channel_id] = { agent_id: a.agent.id, type: a.type };
      changes.push({ op: 'remove', agent_id: a.agent.id, channel_id: a.channel_id });
      log(`${a.type} channel ${a.channel_id} on ${a.instance.pane_id} was detached by hand: removing it`);
      item(a, 'detached', OFF_REASON, true);
      continue;
    }
    let r;
    try {
      if (!type.attach) r = { state: 'attached' }; // a configured type that keeps no live attachment
      else if (type.status && type.status(ctx) === 'attached') r = { state: 'attached' };
      else {
        r = type.attach(ctx);
        log(`attach ${a.type} channel ${a.channel_id} on ${a.instance.pane_id}: ${r.state}${r.reason ? ` (${r.reason})` : ''}`);
      }
    } catch (e) { r = { state: 'failed', reason: e.message || String(e) }; }
    if (r.state === 'attached') {
      attachments[a.channel_id] = { agent_id: a.agent.id, pane_id: a.instance.pane_id, type: a.type, config: a.config };
      watched.add(a.channel_id);
    } else delete attachments[a.channel_id];
    item(a, r.state, r.reason, true);
  }
  for (const x of plan.report) item(x, x.state, x.reason, x.valid);
  for (const o of plan.observe) {
    if (stuck.has(`${o.type} ${o.instance.pane_id}`)) continue;
    let seen = null;
    try { seen = getType(o.type).observe(ctxFor(o)); } catch (e) { log(`observe ${o.type} on ${o.instance.pane_id} failed: ${e.message}`); }
    if (!seen) continue;
    changes.push({ op: 'add', agent_id: o.agent.id, type: o.type, config: seen.config });
    log(`${o.type} attached by hand on ${o.instance.pane_id}: adding it to ${o.agent.id}`);
  }
  return { attachments, turnedOff, watched, report, changes };
}

module.exports = { planAttachments, runAttachments };
