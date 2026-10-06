'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('smol-toml');

const KEYS = new Set(['server', 'token_file', 'node_id', 'ssh_target', 'herdr_session', 'accepted_spaces', 'profiles', 'channels']);
const DEFAULT_TOKEN_FILE = '~/.config/rostr/node.token';

const configPath = () => process.env.ROSTR_NODE_CONFIG || path.join(os.homedir(), '.config/rostr/node.toml');
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);
const isTable = (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

// Parse and validate node.toml (spec §6.2). Throws one Error naming the file and every bad field.
function loadConfig(file = configPath()) {
  const raw = TOML.parse(fs.readFileSync(file, 'utf8'));
  const problems = [];
  const bad = (msg) => problems.push(msg);
  const str = (v) => typeof v === 'string' && v.length > 0;

  for (const key of Object.keys(raw)) if (!KEYS.has(key)) bad(`unknown key "${key}"`);
  let server = null;
  try {
    server = new URL(raw.server);
    if (server.protocol !== 'http:' && server.protocol !== 'https:') bad('server must be an http:// or https:// URL');
  } catch { bad('server must be an http:// or https:// URL (run `rostr-node enroll`)'); }
  if (!str(raw.node_id)) bad('node_id missing (run `rostr-node enroll`)');
  if (raw.token_file !== undefined && !str(raw.token_file)) bad('token_file must be a path');
  if (raw.ssh_target !== undefined && !str(raw.ssh_target)) bad('ssh_target must be a string like "you@this-computer"');
  if (raw.herdr_session !== undefined && !str(raw.herdr_session)) bad('herdr_session must be a session name');
  if (!Array.isArray(raw.accepted_spaces) || !raw.accepted_spaces.every(str)) bad('accepted_spaces must be a list of space slugs');
  const profiles = {};
  if (raw.profiles !== undefined && (typeof raw.profiles !== 'object' || Array.isArray(raw.profiles))) bad('profiles must be tables [profiles.<name>]');
  for (const [name, p] of Object.entries(raw.profiles || {})) {
    if (!Array.isArray(p.argv) || p.argv.length === 0 || !p.argv.every(str)) { bad(`profiles.${name}.argv must be a non-empty list of strings`); continue; }
    const env = p.env || {};
    if (typeof env !== 'object' || Array.isArray(env) || !Object.values(env).every((v) => typeof v === 'string')) { bad(`profiles.${name}.env must be a table of strings`); continue; }
    for (const key of Object.keys(p)) if (key !== 'argv' && key !== 'env') bad(`profiles.${name}: unknown key "${key}"`);
    profiles[name] = {
      argv: p.argv.map(expandHome),
      env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, expandHome(v)])),
    };
  }
  // [channels.<type>]: settings handed to that channel plug-in as they are (spec §6.2, §7).
  const channels = {};
  if (raw.channels !== undefined && !isTable(raw.channels)) bad('channels must be tables [channels.<type>]');
  else {
    for (const [type, settings] of Object.entries(raw.channels || {})) {
      if (isTable(settings)) channels[type] = { ...settings }; // smol-toml tables have a null prototype
      else bad(`channels.${type} must be a table [channels.${type}]`);
    }
  }
  if (problems.length) throw new Error(`${file}: ${problems.join('; ')}`);

  const base = server.href.replace(/\/+$/, '');
  return {
    file,
    server: base,
    ws_url: `${base.replace(/^http/, 'ws')}/v1/node`,
    token_file: expandHome(raw.token_file || DEFAULT_TOKEN_FILE),
    node_id: raw.node_id,
    ssh_target: raw.ssh_target || null,
    herdr_session: raw.herdr_session || 'default',
    accepted_spaces: raw.accepted_spaces,
    profiles,
    channels,
  };
}

function readToken(cfg) {
  let token;
  try { token = fs.readFileSync(cfg.token_file, 'utf8').trim(); } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`${cfg.token_file} missing (run \`rostr-node enroll\`)`);
    throw e;
  }
  if (!token) throw new Error(`${cfg.token_file} is empty`);
  return token;
}

module.exports = { loadConfig, readToken, configPath, expandHome, DEFAULT_TOKEN_FILE };
