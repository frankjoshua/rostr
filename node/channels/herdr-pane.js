'use strict';
// Observed channel: the herdr pane the node bound the agent to (node/hosts/herdr). Display only; rostr never runs
// these commands.
const FIELDS = ['herdr_session', 'socket_path', 'pane_id', 'herdr_name'];

function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('herdr-pane config must be an object');
  for (const f of FIELDS) {
    if (f === 'herdr_name' && config[f] === null) continue; // a bound sleep screen is a pane, not a named herdr agent
    if (typeof config[f] !== 'string' || config[f] === '') throw new Error(`herdr-pane config needs ${f} (non-empty string)`);
  }
}

// Where the agent lives, in one line anyone who sees the agent may read: the pane, and the name herdr knows it by.
const label = ({ pane_id: pane, herdr_name: name }) => (name ? `${pane} · ${name}` : pane);

// ctx.node: {name, ssh_target /* or null */} of this node.
function display(config, { node }) {
  const { herdr_session: session, pane_id: pane, herdr_name: name } = config;
  const base = session !== 'default' ? ['herdr', '--session', session] : ['herdr'];
  const commands = name === null ? {
    send_text: [...base, 'pane', 'send-text', pane, '<text>'],
    submit: [...base, 'pane', 'send-keys', pane, 'enter'],
    read: [...base, 'pane', 'read', pane, '--source', 'recent-unwrapped'],
    status: [...base, 'pane', 'get', pane],
    attach: [...base, 'terminal', 'session', 'control', pane],
  } : {
    prompt: [...base, 'agent', 'prompt', name, '<text>'],
    read: [...base, 'agent', 'read', name, '--source', 'recent-unwrapped'],
    status: [...base, 'agent', 'get', name],
    attach: [...base, 'terminal', 'session', 'control', name],
  };
  if (node.ssh_target) commands.remote_prefix = ['ssh', node.ssh_target];
  return { text: `pane ${pane} on ${node.name}${session !== 'default' ? ` (session ${session})` : ''}`, commands };
}

module.exports = { id: 'herdr-pane', version: 1, source: 'observed', hosts: ['herdr'], validate, display, label };
