'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const t3 = require('./t3-thread');
const { getChannelType, channelTypesFor } = require('./index');

const config = { environment_id: 'env-1', url: 'http://localhost:3773', thread_id: 't1' };

test('t3-thread: an observed channel on T3 Code hosts only', () => {
  assert.equal(getChannelType('t3-thread'), t3);
  assert.deepEqual([t3.source, t3.hosts], ['observed', ['t3code']]);
  assert.deepEqual(channelTypesFor('t3code'), { 't3-thread': t3 });
  assert.equal(channelTypesFor('herdr')['t3-thread'], undefined);
});

test('validate: the environment, its address and the thread; its data directory when it has its own', () => {
  t3.validate(config);
  t3.validate({ ...config, home: '/home/alice/.t3-work' });
  for (const bad of [null, [], {}, { ...config, thread_id: '' }, { ...config, url: 7 }, { environment_id: 'env-1', thread_id: 't1' }, { ...config, home: '~/.t3-work' }]) {
    assert.throws(() => t3.validate(bad), /t3-thread config/);
  }
});

test('label and display: the thread by its title, and how it is reached on the environment\'s computer', () => {
  const instance = { id: 't1', name: 'Fix the flaky build' };
  assert.equal(t3.label(config, { instance }), 'Fix the flaky build');
  assert.equal(t3.label(config, { instance: { id: 't1', name: null } }), 'thread t1');
  assert.equal(t3.label(config), 'thread t1');
  assert.deepEqual(t3.display(config, { node: { name: 'workstation', ssh_target: null }, instance }), {
    text: 'T3 Code thread “Fix the flaky build” (t1) on workstation',
    commands: { prompt: ['t3', 'thread', 'send', 't1', '<text>'], read: ['t3', 'thread', 'show', 't1'] },
  });
  assert.deepEqual(t3.display(config, { node: { name: 'workstation', ssh_target: 'alice@workstation.example.net' }, instance: { id: 't1', name: null } }), {
    text: 'T3 Code thread (t1) on workstation',
    commands: { prompt: ['t3', 'thread', 'send', 't1', '<text>'], read: ['t3', 'thread', 'show', 't1'], remote_prefix: ['ssh', 'alice@workstation.example.net'] },
  });
  // an environment with a data directory of its own is not the one `t3` speaks to by itself
  assert.deepEqual(t3.display({ ...config, home: '/home/alice/.t3-work' }, { node: { name: 'workstation', ssh_target: null }, instance }).commands, {
    prompt: ['t3', 'thread', 'send', '--base-dir', '/home/alice/.t3-work', 't1', '<text>'], read: ['t3', 'thread', 'show', '--base-dir', '/home/alice/.t3-work', 't1'],
  });
});
