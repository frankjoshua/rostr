'use strict';
// Claude Code: the control requests of its Agent SDK, of which `get_usage` is one the SDK marks as experimental.
// No message is sent, so no model runs. CLAUDE_CONFIG_DIR picks the login.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { conversation } = require('./run');
const { obj, list, str, num, isoOf, windowName, HOUR, DAY } = require('./values');

const ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
  '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--tools', ''];
const ENV = { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_AUTO_CONNECT_IDE: '0', CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1' };
const WINDOWS = { five_hour: 5 * HOUR, seven_day: 7 * DAY };

function parse(account, usage, login) {
  if (!str(account.email)) return [{ provider: 'anthropic', state: account.apiKeySource || (account.apiProvider && account.apiProvider !== 'firstParty') ? 'unavailable' : 'signed_out' }];
  const limits = usage.rate_limits_available ? obj(usage.rate_limits) : {};
  const window = (id, w, duration, fields) => {
    const used = num(w.utilization_precise) ?? num(w.utilization);
    return used === null ? [] : [{ id, label: windowName(duration), used_percent: used, duration_ms: duration, resets_at: isoOf(w.resets_at), ...fields }];
  };
  const extra = obj(limits.extra_usage);
  const windows = [
    ...Object.entries(WINDOWS).flatMap(([id, duration]) => window(id, obj(limits[id]), duration)),
    ...list(limits.model_scoped).filter((w) => str(w.display_name)).flatMap((w) => window(`seven_day:${w.display_name}`, w, WINDOWS.seven_day, { tier: w.display_name })),
    ...(extra.is_enabled === true ? window('extra_usage', extra, null, { label: 'Extra usage' }) : []),
  ];
  return [{
    // The answer names no organisation; the login file does, when it is of this same account.
    provider: 'anthropic', email: account.email, workspace: str(login.emailAddress)?.toLowerCase() === account.email.trim().toLowerCase() ? login.organizationUuid : null,
    plan: str(account.subscriptionType)?.replace(/^Claude /, ''), state: windows.length ? 'ok' : 'unavailable', windows,
  }];
}

function loginOf(env) {
  const dir = env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || os.homedir();
  try { return obj(JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')).oauthAccount); } catch { return {}; }
}

const read = ({ argv, env, ...o }) => conversation([...argv, ...ARGS], { ...o, env: { ...ENV, ...env } }, async (ask) => {
  const call = async (request_id, request) => {
    const { response } = await ask({ type: 'control_request', request_id, request }, (m) => m.type === 'control_response' && m.response?.request_id === request_id);
    if (response.subtype !== 'success') throw new Error(`${request.subtype} was refused`);
    return obj(response.response);
  };
  const account = obj((await call('1', { subtype: 'initialize' })).account);
  return parse(account, str(account.email) ? await call('2', { subtype: 'get_usage', skip_behaviors: true }) : {}, loginOf(env));
});

module.exports = { provider: 'anthropic', command: ['claude'], read, parse };
