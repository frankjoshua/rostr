const test = require('node:test');
const assert = require('node:assert/strict');
const { buildInput, exitResults, dueRefusals, buildReport, markSent, queueResults, queueUsage, helloFrame, MAX_REPORT_USAGE } = require('./pass');
const { reconcile } = require('../shared/reconcile');
const { assignHerdrNames: names } = require('./hosts/herdr/names'); // how the herdr adapter names its instances
const { getChannelType: getType } = require('./channels');
const { PROTOCOL } = require('../shared/protocol');

// A host as the engine sees an open one: the address of a bound instance, and the values its [links] templates use.
const host = (session = 'default', socket = '/home/j/.config/herdr/herdr.sock') => ({
  channel: (p) => (p.name || p.asleep ? { type: 'herdr-pane', config: { herdr_session: session, socket_path: socket, pane_id: p.id, herdr_name: p.name } } : null),
  linkValues: (p) => ({ pane_id: p.id, herdr_name: p.name, session, workspace_id: p.workspace_id }),
});

const A = '0192f1c4-0000-7000-8000-000000a3f9c2'; // id suffix a3f9c2
const B = '0192f1c4-0000-7000-8000-0000000bb001';
const cfg = {
  accepted_spaces: ['personal'],
  profiles: { cl: { argv: ['cl'], env: {} }, pl: { argv: ['pl'], env: { CLAUDE_CONFIG_DIR: '/home/j/.claude-work' } } },
  ssh_target: 'alice@workstation',
};
const row = (over) => ({
  id: A, space_id: 's1', space_slug: 'personal', name: 'CIO', kind: 'claude', profile: 'pl', cwd: '/a',
  workspace_label: null, session_id: null, resume: true, relaunch_on_exit: true, enabled: true, tags: [], revision: 1, ...over,
});
const pane = (over) => ({ id: 'w1:p1', workspace_id: 'w1', workspace_label: 'cio', uid: 't1', cwd: '/a',
  kind: 'claude', name: 'cio', status: 'idle', session_id: null, ...over });

test('profile → launch argv and env; herdr name; label defaults to the herdr name', () => {
  const { desired, refused } = buildInput({ agents: [row({ session_id: 'S1' })], bindings: {} }, cfg, [], {}, { names });
  assert.deepEqual(refused, []);
  assert.deepEqual(desired, [{
    id: A, name: 'cio', kind: 'claude', cwd: '/a', workspace_label: 'cio', session_id: 'S1', resume: true, enabled: true, expires_at: null,
    launch: ['pl'], env: { CLAUDE_CONFIG_DIR: '/home/j/.claude-work' },
  }]);
  assert.equal(buildInput({ agents: [row({ workspace_label: 'CIO desk' })], bindings: {} }, cfg, [], {}, { names }).desired[0].workspace_label, 'CIO desk');
});

test('accepted_spaces and unknown profiles refuse (launch_refused); refused agents never reach reconcile', () => {
  const { desired, refused } = buildInput({ agents: [
    row({ id: A, space_slug: 'club' }),
    row({ id: B, profile: 'nope' }),
    row({ id: 'c', space_slug: 'club', enabled: false }), // disabled: refused silently, it would never launch
  ], bindings: {} }, cfg, [], {}, { names });
  assert.deepEqual(desired, []);
  assert.deepEqual(refused, [
    { agent_id: A, type: 'launch_refused', detail: { reason: 'space_not_accepted', space: 'club' } },
    { agent_id: B, type: 'launch_refused', detail: { reason: 'unknown_profile', profile: 'nope' } },
  ]);
});

test('a kind this node does not know (a newer server) refuses that agent only; the others are reconciled', () => {
  const input = buildInput({ agents: [row({ id: A, kind: 'gemini' }), row({ id: B, cwd: '/b' })], bindings: {} }, cfg, [], {}, { names });
  assert.deepEqual(input.refused, [{ agent_id: A, type: 'launch_refused', detail: { reason: 'unknown_kind', kind: 'gemini' } }]);
  const plan = reconcile(input.desired, input.observed, input.bindings, { now: 0, backoff: {} });
  assert.deepEqual(plan.actions.map((a) => [a.type, a.id]), [['launch', B]]);
});

test('a folder spelled otherwise than herdr reports it (trailing slash, doubled slash, ..) is the same folder: the agent keeps its pane', () => {
  for (const cwd of ['/a/', '/a//', '//a', '/b/../a', '/a/.']) {
    const input = buildInput({ agents: [row({ cwd })], bindings: {} }, cfg, [pane()], { [A]: { instance_id: 'w1:p1' } }, { names });
    assert.equal(input.desired[0].cwd, '/a', cwd);
    assert.deepEqual(reconcile(input.desired, input.observed, input.bindings, { now: 0, backoff: {} }).actions, [], cwd);
  }
});

test('a session reference that would read as an option of the agent is no session: the launch continues instead', () => {
  for (const session_id of ['--dangerously-skip-permissions', '-x', 'a\nb', '', 7]) {
    const input = buildInput({ agents: [row({ session_id })], bindings: {} }, cfg, [], {}, { names });
    assert.equal(input.desired[0].session_id, null, String(session_id));
    const [launch] = reconcile(input.desired, input.observed, input.bindings, { now: 0, backoff: {} }).actions;
    assert.deepEqual(launch.argv, ['pl', '--continue'], String(session_id));
  }
});

test('a name held by an unbound pane is taken → id-suffixed herdr name; a bound pane does not take it', () => {
  const observed = [pane({ id: 'w9:p1', name: 'cio', cwd: '/elsewhere' })];
  assert.equal(buildInput({ agents: [row()], bindings: {} }, cfg, observed, {}, { names }).desired[0].name, 'cio-a3f9c2');
  assert.equal(buildInput({ agents: [row()], bindings: {} }, cfg, observed, { [A]: { instance_id: 'w9:p1' } }, { names }).desired[0].name, 'cio');
});

test('two agents named alike on one node: the lower id keeps the name, the other gets the id suffix', () => {
  const { desired } = buildInput({ agents: [row({ id: A }), row({ id: B, cwd: '/b' })], bindings: {} }, cfg, [], {}, { names });
  assert.deepEqual(desired.map((d) => [d.id, d.name]), [[A, 'cio-a3f9c2'], [B, 'cio']]); // B < A
});

test('bindings: local wins, server fills gaps, refused/retired agents dropped', () => {
  const { bindings } = buildInput(
    { agents: [row({ id: A }), row({ id: B, cwd: '/b' })], bindings: { [A]: { instance_id: 'srv' }, [B]: { instance_id: 'w2:p1' }, gone: { instance_id: 'x' } } },
    cfg, [], { [A]: { instance_id: 'w1:p1' }, old: { instance_id: 'y' } }, { names });
  assert.deepEqual(bindings, { [A]: { instance_id: 'w1:p1' }, [B]: { instance_id: 'w2:p1' } });
});

test('a bound pane whose agent exited (plain shell) is presented as the agent, exited → held, no rename, whatever relaunch_on_exit', () => {
  const shell = pane({ kind: null, name: null, status: null });
  const input = buildInput({ agents: [row()], bindings: {} }, cfg, [shell], { [A]: { instance_id: 'w1:p1' } }, { names });
  assert.deepEqual(input.observed[0], { ...shell, kind: 'claude', name: 'cio', status: 'exited' });
  const plan = reconcile(input.desired, input.observed, input.bindings, { now: 0, backoff: {} });
  assert.deepEqual(plan.actions.map((a) => a.type), ['hold']);
  // an exit the node did not watch (a restarted herdr or client): relaunched even when not relaunched on exit
  const kept = buildInput({ agents: [row({ relaunch_on_exit: false })], bindings: {} }, cfg, [shell], { [A]: { instance_id: 'w1:p1' } }, { names });
  assert.deepEqual(reconcile(kept.desired, kept.observed, kept.bindings, { now: 0, backoff: {} }).actions.map((a) => a.type), ['hold']);
});

test('exitResults: one `exited` result per exit', () => {
  const observed = [pane({ status: 'exited' })];
  const first = exitResults(observed, { [A]: 'w1:p1' }, new Set());
  assert.deepEqual(first.results, [{ agent_id: A, type: 'exited', detail: { instance_id: 'w1:p1' } }]);
  assert.deepEqual(exitResults(observed, { [A]: 'w1:p1' }, first.exited).results, []);
  assert.deepEqual([...exitResults([pane()], { [A]: 'w1:p1' }, first.exited).exited], []);
});

test('dueRefusals: first time, on change, then every 30 min', () => {
  const r = { agent_id: A, type: 'launch_refused', detail: { reason: 'space_not_accepted', space: 'club' } };
  let s = dueRefusals([r], new Map(), 0);
  assert.equal(s.results.length, 1);
  assert.equal(dueRefusals([r], s.seen, 60_000).results.length, 0);
  assert.equal(dueRefusals([{ ...r, detail: { reason: 'unknown_profile', profile: 'x' } }], s.seen, 60_000).results.length, 1);
  assert.equal(dueRefusals([r], s.seen, 30 * 60_000).results.length, 1);
  s = dueRefusals([], s.seen, 1);
  assert.equal(s.seen.size, 0);
});

test('buildReport: instances, observed herdr-pane channels via the plug-in, configured items, conflicts, sessions, results', () => {
  const observed = [
    pane(),                                                                              // bound, named
    pane({ id: 'w2:p1', workspace_id: 'w2', kind: 'codex', name: null }),      // untracked agent
    pane({ id: 'w3:p1', workspace_id: 'w3', kind: null, name: null, status: null }), // bound, exited
    pane({ id: 'w4:p1', workspace_id: 'w4', kind: null, name: null, status: null }), // plain shell
  ];
  const pending = { sessions: { [A]: 'S1' }, results: [{ agent_id: A, type: 'launched', detail: {} }] };
  const channelItems = [{ channel_id: 'c1', source: 'configured', state: 'attached', detail: { display: { text: 'Buzz #cio' } } }];
  const f = buildReport({
    observed, bindings: { [A]: { instance_id: 'w1:p1' }, [B]: { instance_id: 'w3:p1' } }, conflicts: [{ id: 'x', instance_ids: ['w5:p1', 'w6:p1'] }],
    pending, host: host(), getType, node: { name: 'workstation', ssh_target: 'alice@workstation' }, revision: 42, channelItems,
  });
  assert.equal(f.type, 'report');
  assert.equal(f.revision, 42); // the desired state the pass worked from: the server registers only from the current one
  assert.deepEqual(f.instances.map((i) => [i.id, i.agent_id, i.status, i.name]), [
    ['w1:p1', A, 'idle', 'cio'], ['w2:p1', null, 'idle', null], ['w3:p1', B, 'exited', null],
  ]);
  assert.deepEqual(f.instances[0], { id: 'w1:p1', uid: 't1', kind: 'claude', name: 'cio', cwd: '/a', status: 'idle', session_id: null, workspace_label: 'cio',
    focused: undefined, session_mtime: undefined, tokens: undefined, agent_id: A, inference: null }); // neutral fields only: nothing of the host's own
  assert.equal(f.instances[0].cwd, '/a');
  // what the host itself says it runs an agent with goes along (herdr says nothing)
  const told = buildReport({ observed: [pane({ profile: 'codex-work' })], bindings: {}, conflicts: [], pending: { sessions: {}, results: [] }, host: host(), getType, node: {} });
  assert.equal(told.instances[0].profile, 'codex-work');
  assert.equal(f.channels.length, 2);
  const [observedChannel, configuredChannel] = f.channels;
  assert.deepEqual({ ...observedChannel, display: undefined }, {
    agent_id: A, type: 'herdr-pane', source: 'observed',
    config: { herdr_session: 'default', socket_path: '/home/j/.config/herdr/herdr.sock', pane_id: 'w1:p1', herdr_name: 'cio' }, display: undefined,
    label: 'w1:p1 · cio', // the plug-in's one line for everyone who may see the agent
  });
  assert.equal(observedChannel.display.text, 'pane w1:p1 on workstation');
  assert.deepEqual(observedChannel.display.commands.remote_prefix, ['ssh', 'alice@workstation']);
  assert.equal(configuredChannel, channelItems[0]);
  assert.deepEqual(f.conflicts, [{ agent_id: 'x', instance_ids: ['w5:p1', 'w6:p1'] }]);
  assert.deepEqual(f.sessions, [{ agent_id: A, session_id: 'S1' }]);
  assert.deepEqual(f.results, pending.results);
  assert.notEqual(f.results, pending.results); // a copy: later passes append to pending
});

test('buildReport links: every reported pane gets each [links] template filled with its values, URL-encoded; none without [links]', () => {
  const observed = [
    pane(),                                                                              // bound
    pane({ id: 'w2:p1', workspace_id: 'w2', kind: 'codex', name: null }),      // untracked agent
    pane({ id: 'w3:p1', workspace_id: 'w3', kind: null, name: null, status: null }), // bound, exited
  ];
  const args = { observed, bindings: { [A]: { instance_id: 'w1:p1' }, [B]: { instance_id: 'w3:p1' } }, conflicts: [], pending: { sessions: {}, results: [] }, host: host('work 2', '/s'), getType, node: {} };
  const links = { web: 'https://workstation.example.net:7317/?pane={pane_id}', all: 'http://x/{session}/{workspace_id}/{herdr_name}' };
  assert.deepEqual(buildReport({ ...args, links }).instances.map((i) => i.links), [
    { web: 'https://workstation.example.net:7317/?pane=w1%3Ap1', all: 'http://x/work%202/w1/cio' },
    { web: 'https://workstation.example.net:7317/?pane=w2%3Ap1', all: 'http://x/work%202/w2/' },
    { web: 'https://workstation.example.net:7317/?pane=w3%3Ap1', all: 'http://x/work%202/w3/' },
  ]);
  assert.ok(buildReport(args).instances.every((i) => !('links' in i)));
});

test('buildReport tokens: each instance carries its pane\'s workspace tokens as observed', () => {
  const tokens = [{ source: 'herdr-workspace', name: 'mr_opened', text: '\u{F04C2} 3' }];
  const observed = [pane({ tokens }), pane({ id: 'w2:p1', workspace_id: 'w2', kind: 'codex', name: null, tokens: [] })];
  const f = buildReport({ observed, bindings: { [A]: { instance_id: 'w1:p1' } }, conflicts: [], pending: { sessions: {}, results: [] }, host: host(), getType, node: {} });
  assert.deepEqual(f.instances.map((i) => i.tokens), [tokens, []]);
});

test('markSent drops what the frame carried, keeps what arrived since', () => {
  const pending = { seq: 2, sessions: { [A]: 'S1', [B]: 'S2' }, results: [{ seq: 1 }, { seq: 2 }] };
  const frame = { sessions: [{ agent_id: A, session_id: 'S1' }, { agent_id: B, session_id: 'S2' }], results: [{ seq: 1 }, { seq: 2 }], usage: [] };
  pending.sessions[B] = 'S3';
  pending.results = [...pending.results, { seq: 3 }];  // a later pass appended (a new array)
  markSent(pending, frame);
  assert.deepEqual(pending, { seq: 2, sessions: { [B]: 'S3' }, results: [{ seq: 3 }] });
});

test('usage: the latest total per key is reported until delivered; a total that changed after sending stays', () => {
  const u = (over) => ({ agent_id: A, session: '/s.jsonl', role: 'main', name: null, model: 'm', hour: '2026-10-06T22:00:00Z', input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, cost: null, ...over });
  const pending = { sessions: {}, results: [] };              // a report.json from before usage tracking
  queueUsage(pending, [u({ input: 5 }), u({ role: 'advisor', name: 'scribe' })]);
  queueUsage(pending, [u({ input: 7 })]);                     // same key: replaces, the server keeps totals
  const frame = buildReport({ observed: [], bindings: {}, conflicts: [], pending, host: host(), getType, node: {} });
  assert.deepEqual(frame.usage, [u({ input: 7 }), u({ role: 'advisor', name: 'scribe' })]);
  queueUsage(pending, [u({ role: 'advisor', name: 'scribe', output: 9 })]); // changed before the write callback
  markSent(pending, frame);
  assert.deepEqual(Object.values(pending.usage), [u({ role: 'advisor', name: 'scribe', output: 9 })]);
  assert.deepEqual(buildReport({ observed: [], bindings: {}, conflicts: [], pending: { sessions: {}, results: [] }, host: host(), getType, node: {} }).usage, []);
});

test('usage: a report carries a bounded number of items; the rest stay pending for the following reports', () => {
  const u = (n) => ({ agent_id: A, session: `/s${n}.jsonl`, role: 'main', name: null, model: 'm', hour: '2026-10-06T22:00:00Z', input: n, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, cost: null });
  const pending = { sessions: {}, results: [] };
  queueUsage(pending, Array.from({ length: MAX_REPORT_USAGE + 5 }, (_, n) => u(n)));
  const report = () => buildReport({ observed: [], bindings: {}, conflicts: [], pending, host: host(), getType, node: {} });
  const first = report();
  assert.equal(first.usage.length, MAX_REPORT_USAGE);
  assert.ok(JSON.stringify(first).length < 1024 * 1024, 'a full report stays well under the 8 MiB the server accepts');
  assert.deepEqual(report().usage, first.usage); // not delivered: the same items again, nothing skipped
  markSent(pending, first);
  assert.equal(Object.keys(pending.usage).length, 5); // only what was sent is cleared
  const second = report();
  assert.deepEqual(second.usage.map((x) => x.input), [0, 1, 2, 3, 4].map((n) => MAX_REPORT_USAGE + n));
  markSent(pending, second);
  assert.deepEqual(report().usage, []);
});

test('queueResults numbers results in order from a time-based seed, so numbers grow across a lost report.json', () => {
  const pending = { sessions: {}, results: [] };
  queueResults(pending, [{ type: 'launched' }, { type: 'renamed' }], 1_700_000_000_000);
  assert.deepEqual(pending.results.map((r) => r.seq), [1_700_000_000_000_001, 1_700_000_000_000_002]);
  queueResults(pending, [{ type: 'exited' }], 1_800_000_000_000); // a seeded counter keeps counting
  assert.equal(pending.results[2].seq, 1_700_000_000_000_003);
  const lost = { sessions: {}, results: [] };                      // state lost: a later seed is above every old number
  queueResults(lost, [{ type: 'launched' }], 1_700_000_001_000);
  assert.ok(lost.results[0].seq > pending.results[2].seq);
});

test('hello: the protocol, the host and what it can do, its channel types; profile names only, never argv or env; may_sleep', () => {
  const what = {
    host: { type: 'herdr', id: 'default', can: ['launch', 'rename', 'relabel', 'close', 'sleep'], describes: 'rostr', durable: false, reads: ['usage', 'model', 'effort'] },
    channelTypes: ['herdr-pane', 'buzz'], versions: { node: '0.2.0', herdr: '0.8.2', plugin: '0.2.0' },
  };
  const h = helloFrame({ ...cfg, may_sleep: false }, what, 7);
  assert.deepEqual(h, {
    type: 'hello', protocol: PROTOCOL, host: what.host, channel_types: ['herdr-pane', 'buzz'], versions: what.versions,
    profiles: ['cl', 'pl'], accepted_spaces: ['personal'], may_sleep: false, ssh_target: 'alice@workstation', last_revision: 7,
  });
  assert.equal(PROTOCOL, 2);
  assert.equal(helloFrame({ ...cfg, may_sleep: true }, what, 0).may_sleep, true);
});

test('a host that cannot launch refuses nothing for a profile or a kind: only the space counts; agents keep their own names', () => {
  const agents = [row({ id: A, kind: 'opencode', profile: 'not-here', name: 'Fix the flaky test' }), row({ id: B, space_slug: 'club' })];
  const input = buildInput({ agents, bindings: { [A]: { instance_id: 'T1' } } }, cfg, [], {}, { launches: false });
  assert.deepEqual(input.refused, [{ agent_id: B, type: 'launch_refused', detail: { reason: 'space_not_accepted', space: 'club' } }]);
  assert.deepEqual(input.desired.map((d) => [d.id, d.name, d.kind, d.workspace_label, d.launch]), [[A, 'Fix the flaky test', 'opencode', 'Fix the flaky test', undefined]]);
  assert.deepEqual(input.bindings, { [A]: { instance_id: 'T1' } });
  assert.deepEqual(reconcile(input.desired, input.observed, input.bindings, { now: 0, can: [], describes: 'host' }).actions, [{ type: 'unbind', id: A }]);
});

test('buildReport: what a host says itself about an instance (its links, its model) is reported; a [links] template of the same name wins', () => {
  const model = { id: 'gpt-6', provider: 'codex', source: 't3-thread', reported_at: '2026-12-05T10:00:00.000Z' };
  const thread = pane({ id: 'T1', session_id: 'T1', links: { web: 'https://t3.example.net/t/T1', pr: 'https://git.example.net/pr/7' }, inference: { model } });
  const args = { observed: [thread], bindings: { [A]: { instance_id: 'T1' } }, conflicts: [], pending: { sessions: {}, results: [] },
    host: { channel: () => null, linkValues: (p) => ({ thread_id: p.id }) }, getType, node: {} };
  const [own] = buildReport(args).instances;
  assert.deepEqual(own.links, thread.links);
  assert.deepEqual(own.inference, { model, effort: null });
  assert.deepEqual(buildReport(args).channels, []); // a host with no address for it: no observed channel
  const reader = { [A]: { instance_id: 'T1', kind: 'claude', session: 'T1', inference: { model: { ...model, id: 'from-a-file' } } } };
  assert.equal(buildReport({ ...args, inference: reader }).instances[0].inference.model.id, 'gpt-6'); // the host's wins
  assert.deepEqual(buildReport({ ...args, links: { web: 'https://mine.example.net/{thread_id}' } }).instances[0].links,
    { web: 'https://mine.example.net/T1', pr: 'https://git.example.net/pr/7' });
});

test('expired cached agents reach cleanup without a launch profile, but never without an accepted space', () => {
  const expires_at = new Date(1000).toISOString();
  const frame = { agents: [row({ expires_at, profile: 'removed', enabled: false })], bindings: { [A]: { instance_id: 'w1:p1' } } };
  const shell = pane({ kind: null, name: null, session_id: null });
  const input = buildInput(frame, cfg, [shell], { [A]: { instance_id: 'w1:p1', uid: 't1' } }, { now: 1000, names });
  assert.equal(input.desired[0].expires_at, expires_at);
  assert.deepEqual(input.refused, []);
  assert.equal(input.observed[0].kind, null, 'cleanup receives the real shell identity');
  assert.equal(input.bindings[A].uid, 't1');
  assert.deepEqual(reconcile(input.desired, input.observed, input.bindings, { now: 1000 }).actions.map((a) => [a.type, a.instance_id]), [['expire', 'w1:p1']]);
  assert.equal(buildInput(frame, { ...cfg, accepted_spaces: [] }, [shell], {}, { now: 1000, names }).desired.length, 0);
  assert.equal(buildInput(frame, cfg, [], {}, { now: 999, names }).desired.length, 0, 'an unexpired agent still needs its profile');
});

test('expiry results use the existing numbered durable report and acknowledgement buffer', () => {
  const expires_at = new Date(1000).toISOString();
  const pending = { sessions: {}, results: [] };
  queueResults(pending, [{ agent_id: A, type: 'expired', detail: { expires_at, instance_id: null } }], 1000);
  const restored = JSON.parse(JSON.stringify(pending));
  const frame = buildReport({ observed: [], bindings: {}, conflicts: [], pending: restored, host: host(), getType, node: {}, revision: 1 });
  assert.deepEqual(frame.results[0], { agent_id: A, type: 'expired', detail: { expires_at, instance_id: null }, seq: 1000001 });
  markSent(restored, frame);
  assert.deepEqual(restored.results, []);
});
