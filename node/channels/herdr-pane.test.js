const test = require('node:test');
const assert = require('node:assert/strict');
const herdrPane = require('./herdr-pane');

const CONFIG = {
  herdr_session: 'default', socket_path: '/home/alice/.config/herdr/herdr.sock',
  pane_id: 'w25:p4', herdr_name: 'cio',
};
const OFFICE = { node: { name: 'workstation', ssh_target: 'alice@workstation' } };

test('herdr-pane is an observed channel type with no attachment', () => {
  assert.equal(herdrPane.id, 'herdr-pane');
  assert.equal(herdrPane.version, 1);
  assert.equal(herdrPane.source, 'observed');
  for (const f of ['status', 'attach', 'detach']) assert.equal(herdrPane[f], undefined);
});

test('display: default session gives v1 contact commands plus remote_prefix from ssh_target', () => {
  assert.deepEqual(herdrPane.display(CONFIG, OFFICE), {
    text: 'pane w25:p4 on workstation',
    commands: {
      prompt: ['herdr', 'agent', 'prompt', 'cio', '<text>'],
      read: ['herdr', 'agent', 'read', 'cio', '--source', 'recent-unwrapped'],
      status: ['herdr', 'agent', 'get', 'cio'],
      attach: ['herdr', 'terminal', 'session', 'control', 'cio'],
      remote_prefix: ['ssh', 'alice@workstation'],
    },
  });
});

test('label: where the agent lives in one line: the pane, and its herdr name when it has one', () => {
  assert.equal(herdrPane.label({ ...CONFIG, pane_id: 'w3:p1', herdr_name: 'reviewer' }), 'w3:p1 · reviewer');
  assert.equal(herdrPane.label({ ...CONFIG, pane_id: 'w3:p1', herdr_name: null }), 'w3:p1'); // a sleep screen's pane
});

test('display: named session adds --session to every command and names the session in the text', () => {
  const { text, commands } = herdrPane.display({ ...CONFIG, herdr_session: 'rostr-test', herdr_name: 'x' }, OFFICE);
  assert.equal(text, 'pane w25:p4 on workstation (session rostr-test)');
  assert.deepEqual(commands.prompt, ['herdr', '--session', 'rostr-test', 'agent', 'prompt', 'x', '<text>']);
  assert.deepEqual(commands.read, ['herdr', '--session', 'rostr-test', 'agent', 'read', 'x', '--source', 'recent-unwrapped']);
  assert.deepEqual(commands.status, ['herdr', '--session', 'rostr-test', 'agent', 'get', 'x']);
  assert.deepEqual(commands.attach, ['herdr', '--session', 'rostr-test', 'terminal', 'session', 'control', 'x']);
});

test('display: remote_prefix only when the node has an ssh_target', () => {
  const noSsh = herdrPane.display(CONFIG, { node: { name: 'laptop-1', ssh_target: null } });
  assert.equal(noSsh.text, 'pane w25:p4 on laptop-1');
  assert.equal('remote_prefix' in noSsh.commands, false);
});

test('validate: accepts a full config', () => {
  assert.doesNotThrow(() => herdrPane.validate(CONFIG));
});

test('validate: every field is a required non-empty string', () => {
  for (const f of ['herdr_session', 'socket_path', 'pane_id', 'herdr_name']) {
    assert.throws(() => herdrPane.validate({ ...CONFIG, [f]: undefined }), new RegExp(f));
    assert.throws(() => herdrPane.validate({ ...CONFIG, [f]: '' }), new RegExp(f));
    assert.throws(() => herdrPane.validate({ ...CONFIG, [f]: 7 }), new RegExp(f));
  }

  const asleep = { ...CONFIG, herdr_name: null };
  herdrPane.validate(asleep);
  const { commands } = herdrPane.display(asleep, { node: { name: 'workstation' } });
  assert.equal(commands.prompt, undefined);
  assert.deepEqual(commands.send_text, ['herdr', 'pane', 'send-text', 'w25:p4', '<text>']);
  assert.deepEqual(commands.submit, ['herdr', 'pane', 'send-keys', 'w25:p4', 'enter']);
});

test('validate: rejects non-objects', () => {
  for (const bad of [null, 'w25:p4', [], 42]) assert.throws(() => herdrPane.validate(bad), /must be an object/);
});
