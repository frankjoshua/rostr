'use strict';
const fs = require('node:fs');
const path = require('node:path');
const TOML = require('smol-toml');
const { configPath, tokenFileFor, expandHome } = require('./config');

// The node of one herdr session (`default` unless `rostr-node enroll … --session <name>`).
const template = (session) => `# rostr node config (spec §6.2). Profiles and env never leave this computer.
server = ""
node_id = ""
token_file = "${tokenFileFor(session)}"
# ssh_target = "you@this-computer"   # contact commands then start with "ssh you@this-computer"
herdr_session = "${session}"
accepted_spaces = []            # space slugs this computer runs agents for, e.g. ["personal", "work"]

# [profiles.claude]             # a launch profile: what runs in the pane (a wrapper script works too)
# argv = ["claude"]
# [profiles.claude-work]
# argv = ["claude"]
# env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }

# [channels.buzz]               # settings for the buzz channel plug-in
# bridge = "~/herdr-buzz/bin/bridge"         # herdr-buzz's bridge script (with \`bridge status\`); required for buzz channels
# identities = "~/.config/buzz-acp/agents"  # default
`;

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

// `rostr-node enroll <server-url> <node-id> [<token>] [--session <name>]`: write server + node_id into the session's
// config file (node.toml, or node.<session>.toml; from the template when missing; herdr_session set for a named
// session) and the token to its token_file with mode 0600. A config it creates is private too (directory 0700,
// file 0600): profile environment lives in it.
function enroll({ server, nodeId, token, session = 'default', file = configPath(session) }) {
  const url = new URL(server); // throws on a bad URL
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('server must be an http:// or https:// URL');
  if (!nodeId) throw new Error('node id missing');
  if (!/^rostr_\S+$/.test(token || '')) throw new Error('token must start with rostr_');

  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; text = template(session); }
  text = setTopLevel(setTopLevel(text, 'server', server.replace(/\/+$/, '')), 'node_id', nodeId);
  if (session !== 'default') text = setTopLevel(text, 'herdr_session', session);
  let parsed; // never write a config we cannot read back
  try { parsed = TOML.parse(text); } catch (e) { throw new Error(`${file}: ${e.message}`); }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 }); // the mode applies only when the file is created

  const tokenFile = expandHome(parsed.token_file || tokenFileFor(session));
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600); // mode above only applies when the file is created
  return { file, tokenFile };
}

module.exports = { enroll, setTopLevel, template };
