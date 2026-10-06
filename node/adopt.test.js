const test = require('node:test');
const assert = require('node:assert/strict');
const { adoptBody } = require('./adopt');

const cfg = { file: '/c/node.toml', node_id: 'n1', accepted_spaces: ['personal'], profiles: { cl: { argv: ['cl'] }, omp: { argv: ['omp'] } } };
const pane = { pane_id: 'w3:p1', workspace_label: 'CIO', kind: 'omp', agent_name: null };

test('defaults: name from workspace label, the only accepted space, the profile named like the kind', () => {
  assert.deepEqual(adoptBody(cfg, pane, {}), { node: 'n1', pane_id: 'w3:p1', space: 'personal', name: 'CIO', profile: 'omp' });
  assert.equal(adoptBody(cfg, { ...pane, agent_name: 'cio' }, {}).name, 'cio');
});

test('env overrides; ambiguous or unknown choices are errors that say what to set', () => {
  const two = { ...cfg, accepted_spaces: ['personal', 'work'] };
  assert.deepEqual(adoptBody(two, { ...pane, kind: 'claude' }, { ROSTR_ADOPT_SPACE: 'work', ROSTR_ADOPT_PROFILE: 'cl', ROSTR_ADOPT_NAME: 'ops' }),
    { node: 'n1', pane_id: 'w3:p1', space: 'work', name: 'ops', profile: 'cl' });
  assert.throws(() => adoptBody(two, pane, {}), /set ROSTR_ADOPT_SPACE to one of: personal, work/);
  assert.throws(() => adoptBody(cfg, { ...pane, kind: 'claude' }, {}), /set ROSTR_ADOPT_PROFILE to one of: cl, omp/);
  assert.throws(() => adoptBody(cfg, pane, { ROSTR_ADOPT_SPACE: 'club' }), /"club" is not in accepted_spaces/);
  assert.throws(() => adoptBody(cfg, { ...pane, kind: null }, {}), /has no detected agent/);
  assert.throws(() => adoptBody(cfg, undefined, {}), /pane not found/);
});
