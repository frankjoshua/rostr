'use strict';
// Antigravity's CLI: `agy usage --json`. It names the account only in its log, which goes to a file of ours.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { output, json } = require('./run');
const { obj, list, str, isAmount, isoOf, windowName, HOUR, DAY } = require('./values');

const WINDOWS = { '5h': 5 * HOUR, weekly: 7 * DAY };

function parse(answer, log) {
  if (answer.status !== 'SUCCESS') throw new Error('it could not read the usage');
  const windows = list(obj(obj(answer.command).data).groups).flatMap((group) => list(group.buckets).flatMap((b) => {
    if (!str(b.id) || !isAmount(b.remaining_fraction)) return [];
    const duration = WINDOWS[b.window] ?? null;
    return [{ id: b.id, label: windowName(duration) ?? str(b.name) ?? b.id, tier: str(group.name)?.replace(/ models$/i, ''),
      used_percent: Math.max(0, 1 - b.remaining_fraction) * 100, duration_ms: duration, resets_at: isoOf(b.reset_time) }];
  }));
  return [{ provider: 'google-antigravity', email: /applyAuthResult: email=([^,\s@]+@[^,\s@]+),/.exec(log)?.[1], state: windows.length ? 'ok' : 'unavailable', windows }];
}

async function read({ argv, env, ...o }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rostr-limits-'));
  const log = path.join(dir, 'log');
  try {
    const text = await output([...argv, '--log-file', log, 'usage', '--json'], { ...o, env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...env } });
    return parse(obj(json(text)), await fs.readFile(log, 'utf8').catch(() => ''));
  } catch (e) {
    if (/please sign in/i.test(e.stderr ?? '')) return [{ provider: 'google-antigravity', state: 'signed_out' }];
    throw e;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { provider: 'google-antigravity', command: ['agy'], read, parse };
