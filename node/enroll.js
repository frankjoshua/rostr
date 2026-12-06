'use strict';
const fs = require('node:fs');
const path = require('node:path');
const TOML = require('smol-toml');
const { configPath, tokenFileFor, expandHome } = require('./config');
const { getHost, hostTypes } = require('./hosts');
const { channelTypesFor } = require('./channels');

// The [host] table of a new config: the system the node serves, then what was asked for it (`rostr-node enroll
// --session work2`: the herdr session), then the host's own starting lines (its adapter's `template`).
const hostTable = (host, set) => `[host]                          # the system this node serves
type = ${JSON.stringify(host)}
${Object.entries(set).map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`).join('')}${getHost(host).template ?? ''}`; // a JSON string is a valid TOML basic string

// What rostr starts agents with, on a host it starts them in.
const PROFILES = `
# [profiles.claude]             # a launch profile: what runs for the agent (a wrapper script works too)
# argv = ["claude"]
# [profiles.claude-work]
# argv = ["claude"]
# env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }
`;
const BUZZ = `
# [channels.buzz]               # settings for the buzz channel plug-in
# bridge = "~/herdr-buzz/bin/bridge"         # herdr-buzz's bridge script (with \`bridge status\`); required for buzz channels
# identities = "~/.config/buzz-acp/agents"  # default
`;
// A host that describes its own agents has them started in it: they become agents by being registered.
const REGISTER = `
# [register]                    # every agent this node sees in its host becomes an agent in rostr
# space = ""                    # the space they go to: one of accepted_spaces, where this node holds the operator role
`;

const template = (host, set) => {
  const { traits } = getHost(host);
  return `# rostr node config (spec §6.2). Profiles and env never leave this computer.
server = ""
node_id = ""
# token_file = "…"                   # default: beside this file under its name (node.toml → node.token)
# ssh_target = "you@this-computer"   # contact commands then start with "ssh you@this-computer"
accepted_spaces = []            # space slugs this computer runs agents for, e.g. ["personal", "work"]

${hostTable(host, set)}${traits.can.includes('launch') ? PROFILES : ''}${Object.hasOwn(channelTypesFor(host), 'buzz') ? BUZZ : ''}${traits.describes === 'host' ? REGISTER : ''}`;
};

// Replace `key = …` above the first [table], or add it at the top. Line edits keep the user's comments.
function setTopLevel(text, key, value) {
  const lines = text.split('\n');
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const end = firstTable < 0 ? lines.length : firstTable;
  const line = `${key} = ${JSON.stringify(value)}`; // a JSON string is a valid TOML basic string
  const i = lines.slice(0, end).findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
  if (i >= 0) lines[i] = line; else lines.unshift(line);
  return lines.join('\n');
}

// `rostr-node enroll <server-url> <node-id> [<token>] [--host <type>] [--config <file> | --session <name>]`: write
// server + node_id into the node's config file (from the template when missing; a file without a [host] table gets
// one for `host` with `set`, an existing table is the user's) and the token to its token_file with mode 0600. A
// config it creates is private too (directory 0700, file 0600): profile environment lives in it.
function enroll({ server, nodeId, token, file = configPath(), host = 'herdr', set = {} }) {
  const url = new URL(server); // throws on a bad URL
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('server must be an http:// or https:// URL');
  if (!nodeId) throw new Error('node id missing');
  if (!/^rostr_\S+$/.test(token || '')) throw new Error('token must start with rostr_');
  if (!getHost(host)) throw new Error(`"${host}" is not a host this client knows (${hostTypes().join(', ')})`);

  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; text = template(host, set); }
  text = setTopLevel(setTopLevel(text, 'server', server.replace(/\/+$/, '')), 'node_id', nodeId);
  let parsed; // never write a config we cannot read back
  try { parsed = TOML.parse(text); } catch (e) { throw new Error(`${file}: ${e.message}`); }
  if (parsed.host === undefined) text = `${text.replace(/\n*$/, '\n')}\n${hostTable(host, set)}`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 }); // the mode applies only when the file is created

  const tokenFile = expandHome(parsed.token_file || tokenFileFor(file));
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600); // mode above only applies when the file is created
  return { file, tokenFile };
}

module.exports = { enroll, setTopLevel, template };
