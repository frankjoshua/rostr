'use strict';
const fs = require('node:fs');
const path = require('node:path');

const PASTE_START = '\x1b[200~', PASTE_END = '\x1b[201~';
const MAX_PROMPT_BYTES = 120 * 1024; // below Linux's limit for a single exec argument
const wakePath = (desiredPath, id) => path.join(path.dirname(desiredPath), `wake-${id}.json`);

function createWakeInput() {
  let text = '', tail = '', pasting = false, overflow = false;
  function push(chunk) {
    const input = tail + chunk;
    tail = '';
    let submit = false;
    for (let i = 0; i < input.length; i++) {
      const c = input[i];
      if (c === '\x1b') {
        const marker = [PASTE_START, PASTE_END].find((m) => input.startsWith(m, i));
        if (marker) { pasting = marker === PASTE_START; i += marker.length - 1; submit = false; continue; }
        const rest = input.slice(i);
        if (PASTE_START.startsWith(rest) || PASTE_END.startsWith(rest)) { tail = rest; break; }
      }
      submit = !pasting && (c === '\r' || c === '\n');
      if (!pasting && c === '\x03') { text = ''; overflow = false; }
      else if (!pasting && (c === '\x7f' || c === '\b')) text = text.replace(/[^]$/u, '');
      else if (c !== '\0' && !overflow) {
        if (text.length > MAX_PROMPT_BYTES) overflow = true;
        else text += c;
      }
    }
    return submit && !tail;
  }
  function take() {
    const message = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const tooLong = overflow || Buffer.byteLength(message) > MAX_PROMPT_BYTES;
    text = '';
    overflow = false;
    return tooLong ? null : message;
  }
  return { push, take };
}

function main(desiredPath, id, asleepAt, configPath, session) {
  const agent = () => JSON.parse(fs.readFileSync(desiredPath, 'utf8')).agents.find((a) => a.id === id);
  const asleep = agent();
  if (asleep?.asleep_at !== asleepAt) return; // a wake or edit beat pane run
  const name = asleep.name.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  const input = createWakeInput();
  const stdin = process.stdin;
  const out = (value) => fs.writeSync(process.stdout.fd, value);
  const raw = (on) => { stdin.setRawMode(on); out(on ? '\x1b[?2004h' : '\x1b[?2004l'); };
  let timer;
  function finish() {
    const message = input.take();
    if (message === null) { out('\r\nMessage too long; send a shorter message, or press Enter to wake.\r\n'); return; }
    const current = agent();
    if (current?.asleep_at !== asleepAt || !current.enabled || current.kind !== 'omp'
      || (current.expires_at && Date.parse(current.expires_at) <= Date.now())) return;
    const { loadConfig } = require('./config');
    const { resumeArgs } = require('../shared/reconcile');
    const { cleanSession } = require('../shared/clean');
    const config = loadConfig(configPath, session);
    const profile = Object.hasOwn(config.profiles, current.profile) && config.profiles[current.profile];
    if (!profile || !config.accepted_spaces.includes(current.space_slug)) throw new Error('no accepted launch profile for this agent');
    const resume = resumeArgs('omp', current.resume, cleanSession(current.session_id));
    // -- makes even flag-shaped messages and @file text literal. Nothing typed enters rostr's report.
    const argv = ['env', ...profile.argv, ...resume, ...(message ? ['--', message] : [])];
    const wake = wakePath(desiredPath, id);
    fs.writeFileSync(`${wake}.tmp`, JSON.stringify({ asleep_at: asleepAt, woke_at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(`${wake}.tmp`, wake);
    raw(false);
    try {
      process.execve('/usr/bin/env', argv, { ...process.env, ...profile.env });
    } catch (error) {
      fs.unlinkSync(wake);
      raw(true);
      throw error;
    }
  }
  process.on('SIGTERM', () => { raw(false); process.exit(0); });
  stdin.setEncoding('utf8');
  raw(true);
  out(`${name} is asleep (idle since ${asleep.idle_since}). Type a message and press Enter to wake it, or just press Enter.\r\n`);
  stdin.on('data', (chunk) => {
    clearTimeout(timer);
    if (input.push(chunk)) timer = setTimeout(() => {
      try { finish(); } catch (e) { out(`\r\nCould not wake ${name}: ${e.message}\r\n`); }
    }, 1000);
  });
}

if (require.main === module) main(...process.argv.slice(2));
module.exports = { createWakeInput, wakePath };
