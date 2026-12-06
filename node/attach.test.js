const test = require('node:test');
const assert = require('node:assert/strict');
const { planAttachments, runAttachments } = require('./attach');

const A = '0192f1c4-0000-7000-8000-000000a3f9c2';
const CFG = { ok: 'x' };
const REC = { c1: { agent_id: A, instance_id: 'w1:p1', type: 'fake', config: CFG } };

// A configured channel type whose status/attach/detach record their calls. paneState: instance id → status answer.
function registry(paneState = {}, { fail } = {}) {
  const calls = [];
  const fake = {
    id: 'fake', version: 1, source: 'configured',
    validate(c) { if (!c?.ok) throw new Error('fake: config needs ok'); },
    display(c) { return { text: `fake ${c.ok}` }; },
    label(c) { return `fake #${c.ok}`; },
    status(ctx) { calls.push(`status ${ctx.instance.id}`); return paneState[ctx.instance.id] || 'detached'; },
    attach(ctx) {
      calls.push(`attach ${ctx.instance.id} ${ctx.config.ok} ${ctx.settings.k} ${ctx.instance.name}`);
      if (fail instanceof Error) throw fail;
      return fail ? { state: 'failed', reason: fail } : { state: 'attached' };
    },
    detach(ctx) { calls.push(`detach ${ctx.instance.id}`); },
  };
  return { calls, getType: (id) => (id === 'fake' ? fake : null) };
}
const ch = (over) => ({ id: 'c1', type: 'fake', config: CFG, ord: 0, ...over });
const agent = (over) => ({ id: A, enabled: true, channels: [ch()], ...over });
const pane = (id, kind = 'claude') => [id, { id, kind, name: kind && 'cio' }];
const world = (over) => ({
  desired: [agent()], bindings: { [A]: { instance_id: 'w1:p1' } }, observedById: new Map([pane('w1:p1')]),
  attachments: {}, refused: new Set(), ...over,
});
function pass(over, r) {
  const plan = planAttachments({ ...world(over), getType: r.getType, observers: [] });
  return { plan, ...runAttachments(plan, { settings: { fake: { k: 'v' } }, node: { name: 'office', ssh_target: null }, sys: {}, getType: r.getType }) };
}
const attached = { channel_id: 'c1', source: 'configured', state: 'attached', detail: { display: { text: 'fake x' }, label: 'fake #x' } };
const notRunning = { channel_id: 'c1', source: 'configured', state: 'detached', detail: { display: { text: 'fake x' }, label: 'fake #x', reason: 'agent not running' } };

test('attach when detached: status, then attach with settings and herdr name; recorded; reported attached', () => {
  const r = registry();
  const out = pass({}, r);
  assert.deepEqual(out.plan.detach, []);
  assert.deepEqual(r.calls, ['status w1:p1', 'attach w1:p1 x v cio']);
  assert.deepEqual(out.attachments, REC);
  assert.deepEqual(out.report, [attached]);
});

test('skip when attached: status only, record kept', () => {
  const r = registry({ 'w1:p1': 'attached' });
  const out = pass({ attachments: REC }, r);
  assert.deepEqual(out.plan.keep, REC);
  assert.deepEqual(r.calls, ['status w1:p1']);
  assert.deepEqual(out.attachments, REC);
  assert.deepEqual(out.report, [attached]);
});

test('attach failure (returned or thrown) → failed with the reason, not recorded', () => {
  for (const [fail, reason] of [['no pinned Buzz identity /x/ops.env', 'no pinned Buzz identity /x/ops.env'], [new Error('boom'), 'boom']]) {
    const out = pass({ attachments: REC }, registry({}, { fail }));
    assert.deepEqual(out.attachments, {});
    assert.deepEqual(out.report, [{ channel_id: 'c1', source: 'configured', state: 'failed', detail: { display: { text: 'fake x' }, label: 'fake #x', reason } }]);
  }
});

test('unknown type → failed "no plug-in"; invalid config → failed with the message; no plug-in I/O', () => {
  const r = registry();
  const out = pass({
    desired: [agent({ channels: [ch({ id: 'c1', type: 'slack' }), ch({ id: 'c2', config: {} })] })],
    attachments: { c1: { ...REC.c1, type: 'slack' } }, // recorded under a type this node no longer has: forgotten
  }, r);
  assert.deepEqual(out.plan.attach, []);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(out.attachments, {});
  assert.deepEqual(out.report, [
    { channel_id: 'c1', source: 'configured', state: 'failed', detail: { reason: 'no plug-in "slack" on this node' } },
    { channel_id: 'c2', source: 'configured', state: 'failed', detail: { reason: 'fake: config needs ok' } },
  ]);
});

test('agent not running (unbound, exited, launch refused) → detached; its recorded attachment is detached', () => {
  for (const over of [
    { bindings: {} },                                   // its pane was closed
    { observedById: new Map([pane('w1:p1', null)]) },   // exited: the pane is a plain shell again
    { refused: new Set([A]) },                          // launch_refused on this node
  ]) {
    const r = registry({ 'w1:p1': 'attached' });
    const out = pass({ attachments: REC, ...over }, r);
    assert.deepEqual(r.calls, ['detach w1:p1']);
    assert.deepEqual(out.attachments, {});
    assert.deepEqual(out.report, [notRunning]);
  }
});

test('channel removed → detached on its pane and forgotten; no report item', () => {
  const r = registry({ 'w1:p1': 'attached' });
  const out = pass({ desired: [agent({ channels: [] })], attachments: REC }, r);
  assert.deepEqual(r.calls, ['detach w1:p1']);
  assert.deepEqual(out.attachments, {});
  assert.deepEqual(out.report, []);
});

test('pane changed → detach on the old pane, attach on the new; a changed config re-attaches too', () => {
  let r = registry({ 'w1:p1': 'attached' });
  let out = pass({ bindings: { [A]: { instance_id: 'w2:p1' } }, observedById: new Map([pane('w2:p1')]), attachments: REC }, r);
  assert.deepEqual(r.calls, ['detach w1:p1', 'status w2:p1', 'attach w2:p1 x v cio']);
  assert.deepEqual(out.attachments, { c1: { ...REC.c1, instance_id: 'w2:p1' } });
  r = registry();
  out = pass({ desired: [agent({ channels: [ch({ config: { ok: 'y' } })] })], attachments: REC }, r);
  assert.deepEqual(r.calls, ['detach w1:p1', 'status w1:p1', 'attach w1:p1 y v cio']);
  assert.deepEqual(out.attachments.c1.config, { ok: 'y' });
});

test('disabled agent → detached and detach; retired agent (gone from desired) → detach, no report item', () => {
  let r = registry({ 'w1:p1': 'attached' });
  let out = pass({ desired: [agent({ enabled: false })], attachments: REC }, r);
  assert.deepEqual(r.calls, ['detach w1:p1']);
  assert.deepEqual(out.report, [notRunning]);
  assert.deepEqual(out.attachments, {});
  r = registry({ 'w1:p1': 'attached' });
  out = pass({ desired: [], attachments: REC }, r);
  assert.deepEqual(out.plan.detach, [{ channel_id: 'c1', type: 'fake', agent_id: A, instance_id: 'w1:p1', agent: null, config: null, record: REC.c1 }]);
  assert.deepEqual(r.calls, ['detach w1:p1']);
  assert.deepEqual(out.report, []);
});

test('attached by hand: a running agent with no configured channel of an observing type gets what is on its pane added', () => {
  const calls = [];
  const watch = {
    id: 'watch', version: 1, source: 'configured', validate() {}, display: (c) => ({ text: `watch ${c.n}` }), label: (c) => `watch ${c.n}`,
    observe(ctx) { calls.push(`observe ${ctx.instance.id} ${ctx.settings.k}`); return ctx.instance.id === 'w1:p1' ? { config: { n: 1 } } : null; },
  };
  const getType = (id) => (id === 'watch' ? watch : null);
  const B = '0192f1c4-0000-7000-8000-0000000000bb', C = '0192f1c4-0000-7000-8000-0000000000cc', D = '0192f1c4-0000-7000-8000-0000000000dd';
  const plan = planAttachments({
    desired: [agent({ channels: [] }), agent({ id: B, channels: [{ id: 'c2', type: 'watch', config: { n: 2 }, ord: 0 }] }),
      agent({ id: C, channels: [] }), agent({ id: D, channels: [] })],
    bindings: { [A]: { instance_id: 'w1:p1' }, [B]: { instance_id: 'w2:p1' }, [D]: { instance_id: 'w4:p1' } }, // C is not running
    observedById: new Map([pane('w1:p1'), pane('w2:p1'), pane('w4:p1')]), attachments: {}, refused: new Set(),
    getType, observers: [watch],
  });
  const out = runAttachments(plan, { settings: { watch: { k: 'v' } }, node: {}, sys: {}, getType });
  assert.deepEqual(calls, ['observe w1:p1 v', 'observe w4:p1 v']); // B's channel is configured already
  assert.deepEqual(out.changes, [{ op: 'add', agent_id: A, type: 'watch', config: { n: 1 } }]);
});

// The fake type with a hand-stop answer per pane.
function handRegistry(stopped) {
  const r = registry();
  const fake = r.getType('fake');
  fake.stoppedByHand = (ctx) => { r.calls.push(`handcheck ${ctx.instance.id}`); return stopped.has(ctx.instance.id); };
  return r;
}
const offReport = { channel_id: 'c1', source: 'configured', state: 'detached', detail: { display: { text: 'fake x' }, label: 'fake #x', reason: 'turned off by hand' } };

test('detached by hand: watched this run, same pane, agent still in it, stopped by hand → turned off, removed, not reattached', () => {
  const r = handRegistry(new Set(['w1:p1']));
  const out = pass({ attachments: REC, watched: new Set(['c1']) }, r);
  assert.deepEqual(r.calls, ['handcheck w1:p1']);                         // no status, no attach
  assert.deepEqual(out.changes, [{ op: 'remove', agent_id: A, channel_id: 'c1' }]);
  assert.deepEqual(out.turnedOff, { c1: { agent_id: A, type: 'fake' } });
  assert.deepEqual(out.attachments, {});
  assert.deepEqual(out.report, [offReport]);
  assert.ok(!out.watched.has('c1'));
});

test('turned off and not yet removed by the server: stays off and asks again; forgotten once desired drops it', () => {
  const r = handRegistry(new Set());
  let out = pass({ turnedOff: { c1: { agent_id: A, type: 'fake' } } }, r);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(out.changes, [{ op: 'remove', agent_id: A, channel_id: 'c1' }]);
  assert.deepEqual(out.report, [offReport]);
  assert.deepEqual(out.turnedOff, { c1: { agent_id: A, type: 'fake' } });
  out = pass({ desired: [agent({ channels: [] })], turnedOff: { c1: { agent_id: A, type: 'fake' } } }, r);
  assert.deepEqual(out.turnedOff, {});
  assert.deepEqual(out.changes, []);
});

test('not detached by hand: a crash (mark left), a new run (after a herdr restart), a new pane → reattached, nothing removed', () => {
  // crash: watched, same pane, but the plug-in sees no hand stop
  let r = handRegistry(new Set());
  let out = pass({ attachments: REC, watched: new Set(['c1']) }, r);
  assert.deepEqual(r.calls, ['handcheck w1:p1', 'status w1:p1', 'attach w1:p1 x v cio']);
  assert.deepEqual(out.changes, []);
  assert.ok(out.watched.has('c1'));
  // a new run of the client has watched nothing: no hand check at all
  r = handRegistry(new Set(['w1:p1']));
  out = pass({ attachments: REC, watched: new Set() }, r);
  assert.deepEqual(r.calls, ['status w1:p1', 'attach w1:p1 x v cio']);
  assert.deepEqual(out.changes, []);
  // the agent moved to a new pane (pane closed, relaunched): the old one is detached, the new one attached
  r = handRegistry(new Set(['w1:p1', 'w2:p1']));
  out = pass({ attachments: REC, watched: new Set(['c1']), bindings: { [A]: { instance_id: 'w2:p1' } }, observedById: new Map([pane('w2:p1')]) }, r);
  assert.deepEqual(r.calls, ['detach w1:p1', 'status w2:p1', 'attach w2:p1 x v cio']);
  assert.deepEqual(out.changes, []);
});

test('a detach that fails is logged as failed, tried again on the next pass, and never read as attached by hand', () => {
  const calls = [], logs = [];
  let stuck = true;
  // a type that both keeps attachments and sees what is on a pane, as buzz does; the bridge stays on w1:p1
  const fake = {
    id: 'fake', version: 1, source: 'configured', validate() {}, display: () => ({ text: 'fake' }), label: () => 'fake',
    status: () => 'attached',
    attach() { calls.push('attach'); return { state: 'attached' }; },
    detach(ctx) { calls.push(`detach ${ctx.instance.id}`); if (stuck) throw new Error('bridge detach exited 1'); },
    observe(ctx) { calls.push(`observe ${ctx.instance.id}`); return stuck ? { config: CFG } : null; },
  };
  const getType = (id) => (id === 'fake' ? fake : null);
  const run = (over) => {
    const plan = planAttachments({ ...world(over), getType, observers: [fake] });
    return runAttachments(plan, { node: {}, sys: {}, getType, log: (m) => logs.push(m) });
  };
  // the operator removed the channel; its agent still runs in the pane
  const removed = { desired: [agent({ channels: [] })], attachments: REC };
  let out = run(removed);
  assert.deepEqual(calls, ['detach w1:p1']);                 // the pane is not looked at
  assert.deepEqual(out.changes, []);                         // so the channel is not added back as attached by hand
  assert.deepEqual(out.attachments, REC);                    // still attached, as far as rostr knows
  assert.deepEqual(logs, ['detach fake channel c1 from w1:p1 failed: bridge detach exited 1']);
  stuck = false;
  out = run({ ...removed, attachments: out.attachments });
  assert.deepEqual(calls.slice(1), ['detach w1:p1', 'observe w1:p1']);
  assert.deepEqual(out.attachments, {});
  assert.equal(logs[1], 'detached fake channel c1 from w1:p1');
  // a changed config: the old attachment could not be detached, so the new one is not reported attached over it
  stuck = true;
  calls.length = 0;
  out = run({ desired: [agent({ channels: [ch({ config: { ok: 'y' } })] })], attachments: REC });
  assert.deepEqual(calls, ['detach w1:p1']);
  assert.deepEqual(out.attachments, REC);
  assert.deepEqual(out.report, [{ channel_id: 'c1', source: 'configured', state: 'failed', detail: { display: { text: 'fake' }, label: 'fake', reason: 'the previous attachment could not be detached' } }]);
  // Moving panes must not overwrite the record of the old bridge while its detach is still failing.
  calls.length = 0;
  const moved = { attachments: REC, bindings: { [A]: { instance_id: 'w1:p2' } }, observedById: new Map([pane('w1:p1'), pane('w1:p2')]) };
  out = run(moved);
  assert.deepEqual(calls, ['detach w1:p1']);
  assert.deepEqual(out.attachments, REC);
  assert.equal(out.report[0].state, 'failed');
  stuck = false;
  fake.status = () => 'detached';
  calls.length = 0;
  out = run({ ...moved, attachments: out.attachments });
  assert.deepEqual(calls, ['detach w1:p1', 'attach']);
  assert.equal(out.attachments.c1.instance_id, 'w1:p2');
  // a pane that is gone has nothing left to detach from: forgotten whatever the plug-in answers
  out = run({ desired: [], attachments: REC, observedById: new Map() });
  assert.deepEqual(out.attachments, {});
});
