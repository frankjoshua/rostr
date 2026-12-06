'use strict';
// The agent programs a node can start again (ponytail: a table, not a plugin system; adding one = one row here).
// A kind's id is the name a host detects the program by.
// resumeArgs: resume a recorded session. continueArgs: no session recorded, continue the most recent one in
// the agent's folder (an agent started before its host integration never reported one).
const KINDS = {
  claude: { resumeArgs: (id) => ['--resume', id],   continueArgs: ['--continue'] },
  codex:  { resumeArgs: (id) => ['resume', id],     continueArgs: ['resume', '--last'] },
  pi:     { resumeArgs: (id) => ['--session', id],  continueArgs: ['--continue'] },
  omp:    { resumeArgs: (id) => [`--resume=${id}`], continueArgs: ['--continue'] },
};
const isKind = (k) => Object.prototype.hasOwnProperty.call(KINDS, k);
module.exports = { KINDS, isKind };
