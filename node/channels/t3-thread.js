'use strict';
// Observed channel: the T3 Code thread an agent is (node/hosts/t3code). Display only; rostr never runs these
// commands. A thread is reached in T3 itself (the agent's `web` link opens it) or, on the environment's own
// computer, with T3's host scripts (`t3 thread`; `send` gives a busy thread the message as its next turn).
// config: the environment (its id and address), the thread, and `home`: the environment's data directory when
// it is not T3's default, without which `t3` would speak to another environment.
const FIELDS = ['environment_id', 'url', 'thread_id'];

function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('t3-thread config must be an object');
  for (const f of FIELDS) if (typeof config[f] !== 'string' || config[f] === '') throw new Error(`t3-thread config needs ${f} (non-empty string)`);
  if (config.home !== undefined && (typeof config.home !== 'string' || !config.home.startsWith('/'))) throw new Error('t3-thread config home must be an absolute path');
}

// Where the agent lives, in one line anyone who sees the agent may read: the thread by its title.
const label = (config, { instance } = {}) => instance?.name || `thread ${config.thread_id}`;

// ctx.node: {name, ssh_target /* or null */} of this node; ctx.instance: the observed thread.
function display(config, { node, instance }) {
  const { thread_id: thread, home } = config;
  const base = home ? ['--base-dir', home] : [];
  const commands = {
    prompt: ['t3', 'thread', 'send', ...base, thread, '<text>'],
    read: ['t3', 'thread', 'show', ...base, thread],
  };
  if (node.ssh_target) commands.remote_prefix = ['ssh', node.ssh_target];
  return { text: `T3 Code thread ${instance?.name ? `“${instance.name}” ` : ''}(${thread}) on ${node.name}`, commands };
}

module.exports = { id: 't3-thread', version: 1, source: 'observed', hosts: ['t3code'], validate, display, label };
