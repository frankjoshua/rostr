const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectUsage, emptyState } = require('./index');
const { projectDir } = require('./claude');

const A = '0192f1c4-0000-7000-8000-000000a3f9c2';
const SID = 'a6351090-b159-4e34-b0b5-7b3ef9f1ac55';
const NOW = Date.parse('2026-10-07T00:00:00Z');
const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const PRICES = { 'claude-sonnet-5-5': { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } };

// Claude Code line shapes (synthetic content, real field names)
const assistant = (timestamp, id, model, input, output, cacheRead, cacheCreate, thinking = 0, over = {}) => ({
  parentUuid: 'p', isSidechain: false, type: 'assistant', uuid: `u-${timestamp}`, timestamp, sessionId: SID, cwd: '/w',
  message: {
    model, id, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }],
    usage: {
      input_tokens: input, cache_creation_input_tokens: cacheCreate, cache_read_input_tokens: cacheRead, output_tokens: output,
      output_tokens_details: { thinking_tokens: thinking }, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard', cache_creation: { ephemeral_1h_input_tokens: cacheCreate, ephemeral_5m_input_tokens: 0 },
    },
  },
  ...over,
});
const user = (timestamp) => ({ parentUuid: null, isSidechain: false, type: 'user', timestamp, sessionId: SID, message: { role: 'user', content: 'hi' } });

function setup({ configDir = '.claude', cwd = '/home/alice/work/my_app.v2' } = {}) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-claude-'));
  const proj = path.join(h, configDir, 'projects', projectDir(cwd));
  fs.mkdirSync(path.join(proj, SID, 'subagents'), { recursive: true });
  const main = path.join(proj, `${SID}.jsonl`);
  fs.writeFileSync(main, jsonl(
    user('2026-10-06T23:45:50.000Z'),
    // one response, three lines (one per content block), output growing: counts once, at 436
    assistant('2026-10-06T23:45:51.319Z', 'msg_011', 'claude-sonnet-5-5', 2, 100, 12521, 30799, 40),
    assistant('2026-10-06T23:45:51.953Z', 'msg_011', 'claude-sonnet-5-5', 2, 300, 12521, 30799, 40),
    assistant('2026-10-06T23:45:52.385Z', 'msg_011', 'claude-sonnet-5-5', 2, 436, 12521, 30799, 40),
    assistant('2026-10-06T23:45:53.321Z', 'msg_012', 'claude-sonnet-5-5', 2, 264, 43320, 15079),
    assistant('2026-10-06T23:46:00.000Z', 'msg_013', 'claude-haiku-5', 7, 9, 0, 0, 0, { isSidechain: true }),
    assistant('2026-10-06T23:47:00.000Z', 'msg_014', '<synthetic>', 0, 0, 0, 0), // an API error line: no usage
  ));
  const sub = path.join(proj, SID, 'subagents', 'agent-arev-entities-08a3540a2e6222ac');
  fs.writeFileSync(`${sub}.jsonl`, jsonl(assistant('2026-10-06T23:50:00.000Z', 'msg_021', 'claude-sonnet-5-5', 3, 30, 300, 0, 0, { isSidechain: true, agentId: 'arev-entities-08a3540a2e6222ac' })));
  fs.writeFileSync(`${sub}.meta.json`, JSON.stringify({ agentType: 'rev-entities', description: 'Review', name: 'rev-entities' }));
  fs.writeFileSync(path.join(proj, SID, 'subagents', 'agent-a1b2c3.jsonl'), jsonl(assistant('2026-10-06T23:51:00.000Z', 'msg_031', 'claude-sonnet-5-5', 1, 1, 0, 0)));
  return { h, main, cwd };
}

const byKey = (items) => Object.fromEntries(items.map((i) => [`${i.role}/${i.name}/${i.model}`, i]));
const nums = (i) => [i.input, i.output, i.cache_read, i.cache_write, i.reasoning, i.cost];

test('claude: each message.id once at its latest counts; sidechain and subagents → subagent (named by meta)', () => {
  const { h } = setup();
  const items = collectUsage([{ agent_id: A, kind: 'claude', session: SID, cwd: null, env: {} }], emptyState(), { home: h, now: NOW, prices: PRICES });
  const k = byKey(items);
  assert.deepEqual(Object.keys(k).sort(), ['main/null/claude-sonnet-5-5', 'subagent/null/claude-haiku-5', 'subagent/null/claude-sonnet-5-5', 'subagent/rev-entities/claude-sonnet-5-5']);
  assert.ok(items.every((i) => i.session === SID && i.hour === '2026-10-06T23:00:00Z'));
  const main = k['main/null/claude-sonnet-5-5'];
  assert.deepEqual(nums(main).slice(0, 5), [4, 700, 55841, 45878, 40]);
  // (4 × 3 + 700 × 15 + 55841 × 0.3 + 45878 × 3.75) / 1e6
  assert.equal(main.cost, 0.1993068);
  assert.deepEqual(nums(k['subagent/rev-entities/claude-sonnet-5-5']).slice(0, 5), [3, 30, 300, 0, 0]);
  assert.deepEqual(nums(k['subagent/null/claude-sonnet-5-5']).slice(0, 5), [1, 1, 0, 0, 0]); // no meta file: no name
  assert.equal(k['subagent/null/claude-haiku-5'].cost, null); // no price for that model
});

test('claude: a response split across two passes still counts once', () => {
  const { h, main } = setup();
  fs.writeFileSync(main, jsonl(assistant('2026-10-06T23:59:59.000Z', 'msg_100', 'claude-sonnet-5-5', 2, 10, 5, 0)));
  const agents = [{ agent_id: A, kind: 'claude', session: SID, cwd: null, env: {} }];
  const state = emptyState();
  const first = byKey(collectUsage(agents, state, { home: h, now: NOW }))['main/null/claude-sonnet-5-5'];
  assert.equal(first.output, 10);
  // the next line of the same response lands after the hour turned: it stays in the first line's hour
  fs.appendFileSync(main, jsonl(assistant('2026-10-07T00:00:01.000Z', 'msg_100', 'claude-sonnet-5-5', 2, 50, 5, 0)));
  const second = collectUsage(agents, state, { home: h, now: NOW + 30_000 });
  assert.deepEqual(second, [{ ...first, output: 50 }]);
});

test('claude: CLAUDE_CONFIG_DIR from the profile env; no session → newest transcript in the cwd project folder', () => {
  const { h, main, cwd } = setup({ configDir: '.claude-work' });
  assert.deepEqual(collectUsage([{ agent_id: A, kind: 'claude', session: SID, cwd, env: {} }], emptyState(), { home: h, now: NOW }), []);
  const env = { CLAUDE_CONFIG_DIR: path.join(h, '.claude-work') };
  const old = path.join(path.dirname(main), 'old.jsonl');
  fs.writeFileSync(old, jsonl(assistant('2026-10-01T00:00:00.000Z', 'msg_x', 'claude-sonnet-5-5', 1, 1, 0, 0)));
  fs.utimesSync(old, new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'));
  const items = collectUsage([{ agent_id: A, kind: 'claude', session: null, cwd, env }], emptyState(), { home: h, now: NOW });
  assert.equal(items.length, 4);
  assert.ok(items.every((i) => i.session === SID)); // the id, as Claude Code's integration reports it later
});

test('claude project folder: / _ . → -', () => {
  assert.equal(projectDir('/home/alice/.herdr/worktrees/my_app'), '-home-alice--herdr-worktrees-my-app');
});

test('claude: an absurd count in a line counts as 0', () => {
  const { h, main } = setup();
  fs.appendFileSync(main, jsonl(assistant('2026-10-06T23:48:00.000Z', 'msg_015', 'claude-sonnet-5-5', 1e20, 7, 0, 0)));
  const k = byKey(collectUsage([{ agent_id: A, kind: 'claude', session: SID, cwd: null, env: {} }], emptyState(), { home: h, now: NOW }));
  assert.deepEqual(nums(k['main/null/claude-sonnet-5-5']).slice(0, 2), [4, 707]);
});

test('claude: a transcript untouched for an hour no longer keeps its message ids in usage.json; its totals go on', () => {
  const { h, main } = setup();
  const agents = [{ agent_id: A, kind: 'claude', session: SID, cwd: null, env: {} }];
  const state = emptyState();
  const written = new Date(NOW - 2 * 3600_000);
  for (const n of fs.readdirSync(h, { recursive: true })) if (n.endsWith('.jsonl')) fs.utimesSync(path.join(h, n), written, written);
  collectUsage(agents, state, { home: h, now: NOW });
  assert.ok(JSON.stringify(state.files).includes('msg_011')); // just read: a later line may still belong to it
  assert.deepEqual(collectUsage(agents, state, { home: h, now: NOW + 10_000 }), []);
  assert.ok(!JSON.stringify(state.files).includes('msg_'));
  fs.appendFileSync(main, jsonl(assistant('2026-10-06T23:55:00.000Z', 'msg_040', 'claude-sonnet-5-5', 1, 9, 0, 0)));
  const k = byKey(collectUsage(agents, state, { home: h, now: NOW + 20_000 }));
  assert.deepEqual(nums(k['main/null/claude-sonnet-5-5']).slice(0, 2), [5, 709]);
});
