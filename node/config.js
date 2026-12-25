'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('smol-toml');
const { isKind } = require('../shared/kinds');
const { cleanCwd } = require('../shared/clean');
const { LINK_NAME_RE, MAX_LINKS, startsHttp, placeholdersIn } = require('../shared/links');
const { getHost, hostTypes } = require('./hosts');
const { CHANNEL_TYPES } = require('./channels');
const { READERS } = require('./limits');

const KEYS = new Set(['server', 'token_file', 'node_id', 'ssh_target', 'accepted_spaces', 'may_sleep', 'host', 'profiles', 'channels', 'usage', 'limits', 'register', 'links']);
const PRICE_FIELDS = ['input', 'output', 'cache_read', 'cache_write']; // USD per million tokens

// One node, one config file: ~/.config/rostr/node.toml unless ROSTR_NODE_CONFIG (or `rostr-node … --config`) names
// another. Its token is beside it under the same name: node.toml → node.token.
const configPath = () => process.env.ROSTR_NODE_CONFIG || path.join(os.homedir(), '.config/rostr/node.toml');
const tokenFileFor = (file) => `${file.replace(/\.toml$/, '')}.token`;
// What a host's own sign-in is kept in, for a host that needs one (`rostr-node login`): node.t3.toml → node.t3.host.json.
const hostCredentialFor = (file) => `${file.replace(/\.toml$/, '')}.host.json`;
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);
const isTable = (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

// Parse and validate a node's config (spec §6.2). Throws one Error naming the file and every bad field.
// [host] names the system this node serves; the rest of that table is the host adapter's own (node/hosts).
function loadConfig(file = configPath()) {
  file = path.resolve(file);
  const text = fs.readFileSync(file, 'utf8');
  let raw;
  try { raw = TOML.parse(text); } catch (e) { throw new Error(`${file}: ${e.message}`); }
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
  let adapter = null, host = null;
  if (!isTable(raw.host) || !str(raw.host.type)) bad(`[host] must say which system this node serves: type = ${hostTypes().map((t) => `"${t}"`).join(' or ')}`);
  else if (!(adapter = getHost(raw.host.type))) bad(`host.type "${raw.host.type}" is not a host this client knows (${hostTypes().join(', ')})`);
  else {
    const { type, ...table } = raw.host; // smol-toml tables have a null prototype
    try { host = { type, ...adapter.settings(table) }; } catch (e) { bad(`host: ${e.message}`); }
  }
  if (!Array.isArray(raw.accepted_spaces) || !raw.accepted_spaces.every(str)) bad('accepted_spaces must be a list of space slugs');
  // may_sleep = true: this computer sleeps (a laptop); /health does not count it, or its agents, while it is away.
  if (raw.may_sleep !== undefined && typeof raw.may_sleep !== 'boolean') bad('may_sleep must be true or false');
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
  // [channels.<type>]: settings handed to that channel plug-in as they are (spec §6.2, §7); a plug-in with
  // validateSettings checks its own.
  const channels = {};
  if (raw.channels !== undefined && !isTable(raw.channels)) bad('channels must be tables [channels.<type>]');
  else {
    for (const [type, settings] of Object.entries(raw.channels || {})) {
      if (!isTable(settings)) { bad(`channels.${type} must be a table [channels.${type}]`); continue; }
      channels[type] = { ...settings }; // smol-toml tables have a null prototype
      try { if (Object.hasOwn(CHANNEL_TYPES, type)) CHANNEL_TYPES[type].validateSettings?.(channels[type]); } catch (e) { bad(`channels.${type}: ${e.message}`); }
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
  // [[limits]]: a tool to ask for the usage limits of its accounts (node/limits), with the command and environment
  // that pick the login; the same tool may be named again for another login.
  const limits = [];
  if (raw.limits !== undefined && !(Array.isArray(raw.limits) && raw.limits.every(isTable))) bad('limits must be tables [[limits]]');
  else {
    for (const l of raw.limits || []) {
      const reader = Object.hasOwn(READERS, l.read) ? READERS[l.read] : null;
      if (!reader) { bad(`limits.read must be one of ${Object.keys(READERS).join(', ')}`); continue; }
      for (const key of Object.keys(l)) if (!['read', 'argv', 'env'].includes(key)) bad(`limits: unknown key "${key}"`);
      const { argv = reader.command, env = {} } = l;
      if (l.argv !== undefined && !reader.command) bad(`limits: ${l.read} runs no command, so it takes no argv`);
      else if (argv && !(Array.isArray(argv) && argv.length > 0 && argv.every(str))) bad(`limits: argv of ${l.read} must be a non-empty list of strings`);
      else if (!isTable(env) || !Object.values(env).every((v) => typeof v === 'string')) bad(`limits: env of ${l.read} must be a table of strings`);
      else limits.push({ read: l.read, argv: argv && argv.map(expandHome), env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, expandHome(v)])) });
    }
  }
  // [register]: every agent this node sees in its host and does not run yet is registered (node/register.js),
  // with profiles[kind] where the host launches. It goes to the space of the agent it works for (the host's owner
  // hints), else to the space of the longest `paths` prefix its folder is under, else to `space`.
  let register = null;
  if (raw.register !== undefined) {
    const r = raw.register;
    if (!isTable(r)) bad('register must be a table [register]');
    else {
      for (const key of Object.keys(r)) if (!['space', 'profiles', 'paths'].includes(key)) bad(`register: unknown key "${key}"`);
      const accepted = (space) => !Array.isArray(raw.accepted_spaces) || raw.accepted_spaces.includes(space);
      if (!str(r.space)) bad('register.space must name the space for agents with no manager');
      else if (!accepted(r.space)) bad(`register.space "${r.space}" is not in accepted_spaces`);
      const rp = {};
      if (r.profiles !== undefined && !isTable(r.profiles)) bad('register.profiles must be a table of kind = "profile"');
      else {
        for (const [kind, name] of Object.entries(r.profiles || {})) {
          if (!isKind(kind)) bad(`register.profiles: unknown kind "${kind}"`);
          else if (!str(name) || !Object.hasOwn(profiles, name)) bad(`register.profiles.${kind} must name a [profiles.<name>] of this file`);
          else rp[kind] = name;
        }
      }
      const paths = [];
      if (r.paths !== undefined && !isTable(r.paths)) bad('register.paths must be a table of "/folder" = "space"');
      else {
        for (const [folder, space] of Object.entries(r.paths || {})) {
          const root = cleanCwd(expandHome(folder));
          if (!root) bad(`register.paths: "${folder}" must be an absolute folder`);
          else if (!str(space) || !accepted(space)) bad(`register.paths."${folder}" must name one of accepted_spaces`);
          else paths.push([root, space]);
        }
      }
      paths.sort((a, b) => b[0].length - a[0].length); // the longest prefix decides
      register = { space: r.space, profiles: rp, paths };
    }
  }
  // [links]: name = URL template, filled per instance with an agent and reported with it (node/pass.js buildReport).
  // The placeholders are the host's own (its adapter's `placeholders`).
  let links = null;
  if (raw.links !== undefined) {
    if (!isTable(raw.links)) bad('links must be a table [links] of name = "https://…" templates');
    else {
      const entries = Object.entries(raw.links);
      if (entries.length > MAX_LINKS) bad(`links: at most ${MAX_LINKS} links`);
      for (const [name, template] of entries) {
        if (!LINK_NAME_RE.test(name)) bad(`links: name "${name}" must match ${LINK_NAME_RE.source}`);
        else if (!startsHttp(template)) bad(`links.${name} must be a string starting https:// or http://`);
        else {
          const known = adapter?.placeholders ?? [];
          const unknown = adapter ? placeholdersIn(template).filter((p) => !known.includes(p)) : [];
          if (unknown.length) bad(`links.${name}: unknown placeholder {${unknown[0]}} (known: ${known.map((p) => `{${p}}`).join(', ')})`);
        }
      }
      links = Object.fromEntries(entries);
    }
  }
  if (problems.length) throw new Error(`${file}: ${problems.join('; ')}`);

  const base = server.href.replace(/\/+$/, '');
  return {
    file,
    server: base,
    ws_url: `${base.replace(/^http/, 'ws')}/v1/node`,
    token_file: expandHome(raw.token_file || tokenFileFor(file)),
    host_credential_file: hostCredentialFor(file),
    node_id: raw.node_id,
    ssh_target: raw.ssh_target || null,
    host,
    // Where this node keeps its state: ROSTR_NODE_STATE (tests), else where its host keeps a node's state, else
    // its own directory under the user's state directory.
    state_dir: process.env.ROSTR_NODE_STATE || adapter.stateDir?.(host)
      || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'rostr', raw.node_id),
    accepted_spaces: raw.accepted_spaces,
    may_sleep: raw.may_sleep === true,
    profiles,
    channels,
    usage: { prices },
    limits,
    register,
    links,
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

// The loop's timings from the environment, read once at loop start; an unset one keeps its default (undefined
// here). The harness shortens them; production sets none.
const TIMING_VARS = { idlePassMs: 'ROSTR_IDLE_PASS_MS', holdMs: 'ROSTR_HOLD_MS', detectPollMs: 'ROSTR_DETECT_POLL_MS', desiredWaitMs: 'ROSTR_DESIRED_WAIT_MS' };
function timings(env = process.env) {
  const out = {}, problems = [];
  for (const [key, name] of Object.entries(TIMING_VARS)) {
    const v = env[name];
    if (v === undefined || v === '') { out[key] = undefined; continue; }
    if (/^[1-9][0-9]*$/.test(v)) out[key] = Number(v);
    else problems.push(`${name} must be a positive whole number of milliseconds`);
  }
  if (problems.length) throw new Error(problems.join(', '));
  return out;
}

module.exports = { loadConfig, readToken, configPath, tokenFileFor, hostCredentialFor, expandHome, timings };
