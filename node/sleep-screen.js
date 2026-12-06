'use strict';
const fs = require('node:fs');
const { SCREEN_TITLE, wakePath, writeWake } = require('./sleep-state');
const { cleanSession } = require('../shared/clean');

const MOUSE_OFF = '\x1b[?9;1000;1001;1002;1003;1004;1005;1006;1015;1016l';
const MAX_PROMPT_BYTES = 120 * 1024; // below Linux's limit for a single exec argument
const QUIET_MS = 1000; // allow the rest of an unbracketed paste to arrive before submitting or exiting

function createWakeInput() {
  let text = '', pasting = false, overflow = false, submit = false;
  let state = '', params = '', mouseBytes = 0, osc = false;
  function push(chunk) {
    let cleared = false;
    for (const c of chunk) {
      if (mouseBytes) { mouseBytes--; continue; }
      if (state === 'string' || state === 'string-esc') {
        if ((osc && c === '\x07') || c === '\x9c' || (state === 'string-esc' && c === '\\')) state = '';
        else state = c === '\x1b' ? 'string-esc' : 'string';
        continue;
      }
      if (!pasting && c === '\x04') { state = ''; return 'eof'; }
      if (!pasting && c === '\x03') {
        text = state = '';
        overflow = submit = false;
        cleared = true;
        continue;
      }
      if (c === '\x1b') { state = 'esc'; continue; }
      if (c === '\x9b' || c === '\x8f') { state = c === '\x9b' ? 'csi' : 'ss3'; params = ''; continue; }
      if ('\x90\x98\x9d\x9e\x9f'.includes(c)) { state = 'string'; osc = c === '\x9d'; continue; }
      if (state === 'esc') {
        if (c === '[' || c === 'O') { state = c === '[' ? 'csi' : 'ss3'; params = ''; continue; }
        if (']PX^_'.includes(c)) { state = 'string'; osc = c === ']'; continue; }
      }
      if (state === 'csi' || state === 'ss3') {
        if (c >= '\x20' && c <= '\x3f') {
          if (params !== null) params = params.length < 3 ? params + c : null;
          continue;
        }
        if (state === 'csi' && c === '[' && params === '') { state = 'ss3'; continue; } // Linux console F1–F5
        if (c >= '\x40' && c <= '\x7e') {
          if (state === 'csi' && c === '~' && (params === '200' || params === '201')) {
            pasting = params === '200';
            submit = false;
          }
          // Legacy X10 mouse reports append three encoded coordinates after the CSI final byte.
          if (state === 'csi' && c === 'M' && params === '') mouseBytes = 3;
          state = '';
          continue;
        }
      } else if (state === 'esc' || state === 'esc-intermediate') {
        if (c >= '\x20' && c <= '\x2f') { state = 'esc-intermediate'; continue; }
        if (c >= '\x30' && c <= '\x7e') { state = ''; continue; }
      }
      state = '';
      const newline = c === '\r' || c === '\n';
      if (!newline && c !== '\t' && (c < ' ' || (c >= '\x7f' && c <= '\x9f'))) {
        if (!pasting && (c === '\x7f' || c === '\b')) { text = text.replace(/[^]$/u, ''); submit = false; }
        continue;
      }
      submit = !pasting && newline;
      if (!overflow) {
        if (text.length > MAX_PROMPT_BYTES) overflow = true;
        else text += c;
      }
    }
    return submit ? 'submit' : cleared ? 'clear' : null;
  }
  function take() {
    const message = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const tooLong = overflow || Buffer.byteLength(message) > MAX_PROMPT_BYTES;
    text = '';
    overflow = submit = false;
    return tooLong ? null : message;
  }
  return { push, take };
}

// argv: desired.json, the agent's id, its asleep_at, the node's config file (a screen started before hosts also
// carries its herdr session, which nothing reads any more).
function main(desiredPath, id, asleepAt, configPath) {
  const agent = () => JSON.parse(fs.readFileSync(desiredPath, 'utf8')).agents.find((a) => a.id === id);
  const out = (value) => fs.writeSync(process.stdout.fd, value);
  const safeText = (value) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  function invalid(current) {
    if (!current) return 'the agent was retired or moved to another node';
    if (!current.enabled) return 'the agent is disabled';
    if (current.expires_at && Date.parse(current.expires_at) <= Date.now()) return 'the agent has expired';
    if (current.asleep_at !== asleepAt) return 'this sleep is no longer current';
    if (current.kind !== 'omp' || !current.resume || !cleanSession(current.session_id)) return 'there is no exact omp session to resume';
    return null;
  }
  const asleep = agent();
  const name = safeText(asleep?.name ?? 'agent');
  const explain = (reason) => out(`\r\nCould not wake ${name}: ${safeText(reason)}.\r\n`);
  const why = invalid(asleep);
  if (why) { explain(why); return; }
  const input = createWakeInput();
  const stdin = process.stdin;
  const title = (value) => out(`\x1b]2;${value}\x07`);
  function raw(on) {
    if (!on) title('');
    stdin.setRawMode(on);
    out(on ? `${MOUSE_OFF}\x1b[=0u\x1b[?2004h` : '\x1b[?2004l');
  }
  let timer, eof = false;
  function leave() {
    clearTimeout(timer);
    raw(false);
    process.exit(0);
  }
  function finish(atEof) {
    const message = input.take();
    const current = agent();
    const reason = invalid(current) ?? (current.cwd !== asleep.cwd ? 'the agent folder changed' : null);
    if (reason) { explain(reason); leave(); return; }
    if (atEof) { out('\r\nStill asleep. Press Enter to wake.\r\n'); return; }
    if (message === null) { out('\r\nMessage too long; send a shorter message, or press Enter to wake.\r\n'); return; }
    const { loadConfig } = require('./config');
    const { resumeArgs } = require('../shared/reconcile');
    const config = loadConfig(configPath);
    const profile = Object.hasOwn(config.profiles, current.profile) && config.profiles[current.profile];
    if (!profile || !config.accepted_spaces.includes(current.space_slug)) {
      explain('there is no accepted launch profile for this agent');
      leave();
      return;
    }
    const resume = resumeArgs('omp', true, cleanSession(current.session_id));
    // -- makes even flag-shaped messages and @file text literal. Nothing typed enters rostr's report.
    const argv = ['env', ...profile.argv, ...resume, ...(message ? ['--', message] : [])];
    writeWake(desiredPath, id, asleepAt, 'input');
    raw(false);
    try {
      process.execve('/usr/bin/env', argv, { ...process.env, ...profile.env });
    } catch (error) {
      fs.rmSync(wakePath(desiredPath, id), { force: true });
      raw(true);
      title(`${SCREEN_TITLE}${process.pid}`);
      throw error;
    }
  }
  process.on('SIGTERM', () => leave());
  stdin.setEncoding('utf8');
  raw(true);
  out(`${name} is asleep (idle since ${asleep.idle_since}). Type a message and press Enter to wake it, or just press Enter.\r\n`);
  stdin.on('data', (chunk) => {
    clearTimeout(timer);
    const action = eof ? 'eof' : input.push(chunk);
    if (action === 'clear') out('\r\n^C Message cleared.\r\n');
    if (action === 'eof' || action === 'submit') {
      eof = action === 'eof';
      timer = setTimeout(() => {
        const atEof = eof;
        eof = false;
        try { finish(atEof); } catch (e) { explain(e.message); }
      }, QUIET_MS);
    }
  });
  title(`${SCREEN_TITLE}${process.pid}`);
}

if (require.main === module) main(...process.argv.slice(2));
module.exports = { createWakeInput };
