'use strict';
// How the readers run a tool: no shell, in the home directory, killed when the time is up, and at most
// MAX_OUTPUT of output kept.
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const MAX_OUTPUT = 1 << 20;
const execute = promisify(execFile);
const options = ({ env, timeoutMs }) => ({ cwd: os.homedir(), env: { ...process.env, ...env }, timeout: timeoutMs, killSignal: 'SIGKILL' });

// Runs a command to its end → its stdout.
async function output([file, ...args], o) {
  const started = execute(file, args, { ...options(o), maxBuffer: MAX_OUTPUT });
  started.child.stdin?.on('error', () => {}).end(); // nothing to read: a command that asks something ends
  return (await started).stdout;
}

const json = (text) => { try { return JSON.parse(text); } catch { throw new Error('its output is not JSON'); } };

// Talks to a command that reads and writes one JSON message per line, and ends it. talk(ask) gets
// ask(message, isAnswer) → the first line isAnswer accepts; its result is the conversation's.
async function conversation([file, ...args], o, talk) {
  const child = spawn(file, args, { ...options(o), stdio: ['pipe', 'pipe', 'ignore'] });
  let waiting = [], rest = '', size = 0, ended = null;
  const end = (error) => { ended ??= error; for (const w of waiting) w.reject(ended); waiting = []; };
  child.on('error', end);
  child.on('close', (code, signal) => end(new Error(signal ? `no answer in ${o.timeoutMs / 1000} s` : `it exited with ${code} before it answered`)));
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_OUTPUT) { end(new Error(`it printed more than ${MAX_OUTPUT} bytes`)); return; }
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; } // a banner between the messages
      waiting = waiting.filter((w) => !w.isAnswer(message) || w.resolve(message));
    }
  });
  const ask = (message, isAnswer) => new Promise((resolve, reject) => {
    if (ended) { reject(ended); return; }
    waiting.push({ isAnswer, resolve, reject });
    child.stdin.write(`${JSON.stringify(message)}\n`);
  });
  const tell = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try { return await talk(ask, tell); } finally { child.kill('SIGKILL'); }
}

module.exports = { output, json, conversation, MAX_OUTPUT };
