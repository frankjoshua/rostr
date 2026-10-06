'use strict';
// ponytail: a table, not a plugin system. Adding a kind = one row here.
// resumeArgs: resume a recorded session. continueArgs: no session recorded, continue the most recent one in
// the agent's folder (an agent started before its herdr integration never reported one).
const KINDS = {
  claude: { herdrKind: 'claude', resumeArgs: (id) => ['--resume', id],   continueArgs: ['--continue'],     sessionSource: 'herdr:claude' },
  codex:  { herdrKind: 'codex',  resumeArgs: (id) => ['resume', id],     continueArgs: ['resume', '--last'], sessionSource: 'herdr:codex' },
  pi:     { herdrKind: 'pi',     resumeArgs: (id) => ['--session', id],  continueArgs: ['--continue'],     sessionSource: 'herdr:pi' },
  omp:    { herdrKind: 'omp',    resumeArgs: (id) => [`--resume=${id}`], continueArgs: ['--continue'],     sessionSource: 'herdr:omp' },
};
const isKind = (k) => Object.prototype.hasOwnProperty.call(KINDS, k);
module.exports = { KINDS, isKind };
