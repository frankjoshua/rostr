'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('smol-toml');
const { isKind } = require('../shared/kinds');
const { nodeSession } = require('./herdr');

const KEYS = new Set(['server', 'token_file', 'node_id', 'ssh_target', 'herdr_session', 'accepted_spaces', 'profiles', 'channels', 'usage', 'workers']);
const DEFAULT_TOKEN_FILE = '~/.config/rostr/node.token';
const PRICE_FIELDS = ['input', 'output', 'cache_read', 'cache_write']; // USD per million tokens

// One node per herdr session: node.toml and node.token for the default session, node.<session>.toml and
// node.<session>.token for any other. ROSTR_NODE_CONFIG names the file outright.
const configPath = (session = nodeSession()) => process.env.ROSTR_NODE_CONFIG
  || path.join(os.homedir(), '.config/rostr', session === 'default' ? 'node.toml' : `node.${session}.toml`);
const tokenFileFor = (session) => (session === 'default' ? DEFAULT_TOKEN_FILE : `~/.config/rostr/node.${session}.token`);
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);
const isTable = (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

// Parse and validate node.toml (spec §6.2) for the node of herdr session `session`. Throws one Error naming the
// file and every bad field.
function loadConfig(file, session = nodeSession()) {
  file ??= configPath(session);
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
  else if (raw.herdr_session !== undefined && raw.herdr_session !== session) {
    bad(`herdr_session = "${raw.herdr_session}" but this is the config of herdr session "${session}" (each session's node has its own file: node.toml for default, node.<session>.toml otherwise)`);
  }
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
  // [usage.prices."<model>"]: what node/usage prices tokens at when the agent's own files carry no cost.
  // input and output are required; an omitted cache price counts those tokens as free.
  const prices = {};
  const usage = raw.usage ?? {};
  if (!isTable(usage)) bad('usage must be a table [usage]');
  else {
    for (const key of Object.keys(usage)) if (key !== 'prices') bad(`usage: unknown key "${key}"`);
    if (usage.prices !== undefined && !isTable(usage.prices)) bad('usage.prices must be tables [usage.prices."<model>"]');
    else {
      for (const [model, p] of Object.entries(usage.prices || {})) {
        const ok = isTable(p) && ['input', 'output'].every((f) => f in p)
          && Object.entries(p).every(([f, v]) => PRICE_FIELDS.includes(f) && Number.isFinite(v) && v >= 0);
        if (ok) prices[model] = { cache_read: 0, cache_write: 0, ...p };
        else bad(`usage.prices."${model}" must set input and output (and may set cache_read, cache_write) in USD per million tokens`);
      }
    }
  }
  // [workers]: agents started in herdr linked worktrees are registered, reporting to the agent named by group 1 of
  // `label` (matched against the workspace label) or, with repo = true, to the agent in the repo's main checkout,
  // and relaunched with profiles[kind] (node/workers.js).
  let workers = null;
  if (raw.workers !== undefined) {
    const w = raw.workers;
    if (!isTable(w)) bad('workers must be a table [workers]');
    else {
      for (const key of Object.keys(w)) if (!['label', 'repo', 'profiles'].includes(key)) bad(`workers: unknown key "${key}"`);
      let label = null;
      if (w.label !== undefined) {
        try {
          label = new RegExp(w.label);
          if (!str(w.label) || new RegExp(`${w.label}|`).exec('').length < 2) { label = null; bad('workers.label must have a capture group naming the agent workers report to'); }
        } catch (e) { bad(`workers.label is not a valid regular expression: ${e.message}`); }
      }
      if (w.repo !== undefined && typeof w.repo !== 'boolean') bad('workers.repo must be true or false');
      if (w.label === undefined && w.repo !== true) bad('workers needs label, repo = true, or both');
      const wp = {};
      if (!isTable(w.profiles)) bad('workers.profiles must be a table of kind = "profile"');
      else {
        for (const [kind, name] of Object.entries(w.profiles)) {
          if (!isKind(kind)) bad(`workers.profiles: unknown kind "${kind}"`);
          else if (!str(name) || !Object.hasOwn(profiles, name)) bad(`workers.profiles.${kind} must name a [profiles.<name>] of this file`);
          else wp[kind] = name;
        }
      }
      workers = { label, repo: w.repo === true, profiles: wp };
    }
  }
  if (problems.length) throw new Error(`${file}: ${problems.join('; ')}`);

  const base = server.href.replace(/\/+$/, '');
  return {
    file,
    server: base,
    ws_url: `${base.replace(/^http/, 'ws')}/v1/node`,
    token_file: expandHome(raw.token_file || tokenFileFor(session)),
    node_id: raw.node_id,
    ssh_target: raw.ssh_target || null,
    herdr_session: session,
    accepted_spaces: raw.accepted_spaces,
    profiles,
    channels,
    usage: { prices },
    workers,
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

module.exports = { loadConfig, readToken, configPath, tokenFileFor, expandHome, DEFAULT_TOKEN_FILE };
