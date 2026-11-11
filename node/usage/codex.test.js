const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectUsage, emptyState } = require('./index');

const A = '0192f1c4-0000-7000-8000-000000a3f9c2';
const SID = '01a10773-ff04-7592-ab9a-2e98657570b7';
const NOW = Date.parse('2026-10-07T00:00:00Z');
const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// Codex rollout line shapes (synthetic content, real field names)
const meta = (id, cwd) => ({ timestamp: '2026-10-06T22:00:00.000Z', type: 'session_meta', payload: { session_id: id, id, timestamp: '2026-10-06T22:00:00.000Z', cwd, originator: 'codex_cli_rs', cli_version: '0.160.0', model_provider: 'openai', base_instructions: { text: 'x'.repeat(2000) } } });
const turn = (timestamp, model) => ({ timestamp, type: 'turn_context', payload: { turn_id: 't', cwd: '/w', model, effort: 'high', summary: 'auto' } });
const tokens = (timestamp, input, cached, output, reasoning) => ({
  timestamp, type: 'event_msg', payload: {
    type: 'token_count', rate_limits: null, info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output },
      last_token_usage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 },
      model_context_window: 258400,
    },
  },
});

function setup(cwd = '/home/alice/proj') {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'rostr-codex-'));
  const day = path.join(h, '.codex/sessions/2026/10/06');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-10-06T22-00-00-${SID}.jsonl`);
  fs.writeFileSync(file, jsonl(
    meta(SID, cwd),
    tokens('2026-10-06T22:00:00.100Z', 0, 0, 0, 0),            // codex's opening zero count
    turn('2026-10-06T22:00:01.000Z', 'gpt-5.6'),
    tokens('2026-10-06T22:08:04.230Z', 26499, 12288, 365, 0),
    { timestamp: '2026-10-06T22:08:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
    tokens('2026-10-06T22:58:11.869Z', 55602, 38656, 470, 0),
    turn('2026-10-06T23:00:00.000Z', 'gpt-5.6-mini'),
    tokens('2026-10-06T23:08:17.856Z', 84877, 67584, 565, 8),
  ));
  return { h, file, cwd };
}

const byHour = (items) => Object.fromEntries(items.map((i) => [`${i.model}@${i.hour}`, [i.input, i.output, i.cache_read, i.cache_write, i.reasoning, i.cost]]));

test('codex: cumulative counts → per-hour deltas; input excludes cached; model from the latest turn_context', () => {
  const { h } = setup();
  const items = collectUsage([{ agent_id: A, kind: 'codex', session: SID, cwd: null, env: {} }], emptyState(), { home: h, now: NOW, prices: { 'gpt-5.6': { input: 1.25, output: 10, cache_read: 0.125, cache_write: 0 } } });
  assert.ok(items.every((i) => i.session === SID && i.role === 'main' && i.name === null));
  assert.deepEqual(byHour(items), {
    // 55602 − 38656 fresh input, 470 output, 38656 cached: (16946 × 1.25 + 470 × 10 + 38656 × 0.125) / 1e6
    'gpt-5.6@2026-10-06T22:00:00Z': [16946, 470, 38656, 0, 0, 0.0307145],
    'gpt-5.6-mini@2026-10-06T23:00:00Z': [29275 - 28928, 95, 28928, 0, 8, null],
  });
});

test('codex: deltas continue across passes; a counter that restarts counts in full', () => {
  const { h, file } = setup();
  const agents = [{ agent_id: A, kind: 'codex', session: SID, cwd: null, env: {} }];
  const state = emptyState();
  collectUsage(agents, state, { home: h, now: NOW });
  fs.appendFileSync(file, jsonl(
    tokens('2026-10-06T23:30:00.000Z', 90000, 70000, 600, 8),  // +5123 input (+2416 cached), +35 output
    tokens('2026-10-06T23:40:00.000Z', 1000, 400, 20, 2),       // restarted: all of it is new
  ));
  assert.deepEqual(byHour(collectUsage(agents, state, { home: h, now: NOW + 30_000 })), {
    'gpt-5.6-mini@2026-10-06T23:00:00Z': [347 + 2707 + 600, 95 + 35 + 20, 28928 + 2416 + 400, 0, 8 + 2, null],
  });
});

test('codex: CODEX_HOME from the profile env; no session → newest rollout started in the agent cwd', () => {
  const { h, cwd } = setup();
  const day = path.join(h, '.codex/sessions/2026/10/07');
  fs.mkdirSync(day, { recursive: true });
  const other = path.join(day, 'rollout-2026-10-07T00-00-00-0000-other.jsonl');
  fs.writeFileSync(other, jsonl(meta('0000-other', '/elsewhere'), turn('2026-10-07T00:00:00.000Z', 'gpt-5.6'), tokens('2026-10-07T00:00:01.000Z', 10, 0, 1, 0)));
  const items = collectUsage([{ agent_id: A, kind: 'codex', session: null, cwd, env: {} }], emptyState(), { home: h, now: NOW });
  assert.equal(items.length, 2);
  assert.ok(items.every((i) => i.session === SID));

  fs.renameSync(path.join(h, '.codex'), path.join(h, 'codex-home'));
  assert.deepEqual(collectUsage([{ agent_id: A, kind: 'codex', session: null, cwd, env: {} }], emptyState(), { home: h, now: NOW }), []);
  assert.equal(collectUsage([{ agent_id: A, kind: 'codex', session: SID, cwd: null, env: { CODEX_HOME: path.join(h, 'codex-home') } }], emptyState(), { home: h, now: NOW }).length, 2);
});

test('codex: an absurd cumulative count is left out, not read as a restarted counter', () => {
  const { h, file } = setup();
  const agents = [{ agent_id: A, kind: 'codex', session: SID, cwd: null, env: {} }];
  const state = emptyState();
  collectUsage(agents, state, { home: h, now: NOW });
  fs.appendFileSync(file, jsonl(
    tokens('2026-10-06T23:30:00.000Z', 1e20, 70000, 600, 8),
    tokens('2026-10-06T23:40:00.000Z', 90000, 70000, 600, 8),  // +5123 input (+2416 cached), +35 output since the last sane line
  ));
  assert.deepEqual(byHour(collectUsage(agents, state, { home: h, now: NOW + 30_000 })), {
    'gpt-5.6-mini@2026-10-06T23:00:00Z': [347 + 2707, 95 + 35, 28928 + 2416, 0, 8, null],
  });
});

test('codex: a session whose rollout is not there yet is looked for again after a while, not on every pass', () => {
  const { h, file } = setup();
  const away = path.join(h, 'not-yet.jsonl');
  fs.renameSync(file, away);
  const agents = [{ agent_id: A, kind: 'codex', session: SID, cwd: null, env: {} }];
  const state = emptyState();
  assert.deepEqual(collectUsage(agents, state, { home: h, now: NOW }), []);
  fs.renameSync(away, file);
  assert.deepEqual(collectUsage(agents, state, { home: h, now: NOW + 10_000 }), []); // the miss is remembered
  assert.equal(collectUsage(agents, state, { home: h, now: NOW + 40_000 }).length, 2);
});

test('codex: a first line longer than one read still names the session and its cwd', () => {
  const { h, file, cwd } = setup();
  const first = meta(SID, cwd);
  first.payload.base_instructions.text = 'x'.repeat(20_000);
  fs.writeFileSync(file, jsonl(first, turn('2026-10-06T22:00:01.000Z', 'gpt-5.6'), tokens('2026-10-06T22:08:04.230Z', 100, 0, 10, 0)));
  const items = collectUsage([{ agent_id: A, kind: 'codex', session: null, cwd, env: {} }], emptyState(), { home: h, now: NOW });
  assert.deepEqual(items.map((i) => [i.session, i.input]), [[SID, 100]]);
});
