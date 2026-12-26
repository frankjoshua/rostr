'use strict';
// herdr pane action "rostr: adopt this pane" (spec §6.1): POST /v1/agents/adopt for HERDR_PANE_ID.
// Needs a person token with operator on the space in ROSTR_TOKEN (the node token cannot manage agents).
// Name, space and profile default from the pane and node.toml; ROSTR_ADOPT_NAME / _SPACE / _PROFILE override.
const { loadConfig } = require('../../config');
const { makeHerdr, socketPathFor, nodeSession, configFor } = require('./cli');
const { observe } = require('./observe');

function adoptBody(cfg, pane, env) {
  if (!pane) throw new Error('pane not found in herdr');
  if (!pane.kind) throw new Error(`pane ${pane.id} has no detected agent`);
  const name = env.ROSTR_ADOPT_NAME || pane.name || pane.workspace_label;
  if (!name) throw new Error('no name to use: set ROSTR_ADOPT_NAME');
  const space = env.ROSTR_ADOPT_SPACE || (cfg.accepted_spaces.length === 1 ? cfg.accepted_spaces[0] : null);
  if (!space) throw new Error(`which space? set ROSTR_ADOPT_SPACE to one of: ${cfg.accepted_spaces.join(', ')}`);
  if (!cfg.accepted_spaces.includes(space)) throw new Error(`space "${space}" is not in accepted_spaces of ${cfg.file}`);
  const names = Object.keys(cfg.profiles);
  const profile = env.ROSTR_ADOPT_PROFILE || (Object.hasOwn(cfg.profiles, pane.kind) ? pane.kind : names.length === 1 ? names[0] : null);
  if (!profile) throw new Error(`which profile? set ROSTR_ADOPT_PROFILE to one of: ${names.join(', ')}`);
  if (!Object.hasOwn(cfg.profiles, profile)) throw new Error(`profile "${profile}" is not defined in ${cfg.file}`);
  return { node: cfg.node_id, instance_id: pane.id, space, name, profile };
}

async function main() {
  const cfg = loadConfig(configFor(nodeSession()));
  const token = process.env.ROSTR_TOKEN;
  if (!token) throw new Error('ROSTR_TOKEN (a person token with operator on the space) is not set');
  const paneId = process.env.HERDR_PANE_ID;
  if (!paneId) throw new Error('HERDR_PANE_ID is not set (run from a herdr pane action)');
  const herdr = makeHerdr({ socketPath: socketPathFor(cfg.host.session) });
  const body = adoptBody(cfg, (await observe(herdr.cli, cfg.host)).instances.find((p) => p.id === paneId), process.env);
  const res = await fetch(`${cfg.server}/v1/agents/adopt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text}`);
  const { agent } = JSON.parse(text);
  console.log(`adopted ${body.instance_id} as "${agent.name}" (${agent.id}) in ${body.space}, profile ${body.profile}`);
}

if (require.main === module) main().catch((e) => { console.error(`rostr adopt: ${e.message}`); process.exit(1); });

module.exports = { adoptBody };
