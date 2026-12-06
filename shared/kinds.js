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
// Any kind's id, as a host may report one rostr cannot start (an agent of a host that launches nothing).
const KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;
const isKindId = (k) => typeof k === 'string' && KIND_RE.test(k);
module.exports = { KINDS, isKind, isKindId };
