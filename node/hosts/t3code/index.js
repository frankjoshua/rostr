'use strict';
// The T3 Code host (spec §7): a node serves one T3 Code environment (its server); an instance is an unsettled
// thread, a workspace its project. rostr only reads there: threads are started, named and settled in T3, and an
// agent follows its thread. Read through the environment's MCP endpoint, signed in as an outside program
// (`rostr-node login`).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mcpClient } = require('./mcp');
const { signIn, readCredential, writeCredential } = require('./oauth');
const { toObserved, fateOf } = require('./observe');

const traits = {
  can: [],             // nothing is launched, renamed, closed or put to sleep from outside
  describes: 'host',   // a thread's title, provider and worktree are the agent's name, kind and folder
  durable: true,       // a settled or archived thread stays known: the record says what ended
  sessions: 'host',    // a thread id is no session file of the agent's program on this computer
  reads: ['model'],    // what a thread says of itself; T3 gives an outside program no spend and no effort
  idlePassMs: 5_000,   // T3 announces no new thread, started turn or settle to an outside program
};

const PAGE = 100;
const LOOKUP_MS = 60_000;     // how long project titles and provider kinds are taken as read
const WARN_BEFORE_MS = 7 * 24 * 3600_000;

// The [host] table: `url`, the environment's own address (http://localhost:3773, or an https one; T3 signs
// outside programs in on those only); `subagents` (true: the threads its agents start for their own subagents
// become agents too, each reporting to its parent's); `home`, the environment's data directory when it is not
// T3's default (its T3CODE_HOME), which the commands shown for reaching a thread then name.
function settings(table) {
  const problems = [];
  for (const key of Object.keys(table)) if (!['url', 'subagents', 'home'].includes(key)) problems.push(`unknown key "${key}"`);
  let url = null;
  try {
    const parsed = new URL(table.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http');
    url = parsed.origin;
  } catch { problems.push('url must be the address of the T3 Code environment, e.g. "http://localhost:3773"'); }
  if (table.subagents !== undefined && typeof table.subagents !== 'boolean') problems.push('subagents must be true or false');
  const home = table.home === undefined ? null : typeof table.home === 'string' && /^(~\/|\/)./.test(table.home) ? path.resolve(table.home.replace(/^~(?=\/)/, os.homedir())) : undefined;
  if (home === undefined) problems.push('home must be the environment\'s data directory, an absolute path or one under ~/');
  if (problems.length) throw new Error(problems.join('; '));
  return { url, subagents: table.subagents === true, home };
}

const clientInfo = () => ({ name: 'rostr', version: require('../../../package.json').version });

// `rostr-node login`: the owner approves read-only access once; the credential is kept beside the node's config.
async function login({ settings: s, cfg, say, input, fetch, pairingCode }) {
  const credential = await signIn({ url: s.url, clientName: `rostr (${os.hostname().split('.')[0]})`, say, input, fetch, pairingCode });
  // Which environment this is, by its own word: the node says so at every hello, also while T3 is not running.
  const mcp = mcpClient({ url: `${s.url}/mcp`, token: () => credential.access_token, clientInfo: clientInfo(), fetch });
  const id = (await mcp.call('t3_environment_read')).environmentId;
  if (typeof id !== 'string' || !id) throw new Error(`${s.url} does not say which environment it is`);
  credential.environment_id = id;
  writeCredential(cfg.host_credential_file, credential);
  return credential;
}

// The host over an MCP connection (mcp.js's): everything a pass asks of it. open() adds the credential.
// s: the [host] settings; environmentId: which environment this is; clock: for the lookups' age.
function hostOver(mcp, { settings: s, environmentId, clock = Date.now }) {
  let lookups = null; // {at, projects: Map, drivers: Map}
  const details = new Map(); // thread id → {at, thread}: what t3_thread_read said of it, and of which state of the thread

  async function pages(tool, args, key) {
    const all = [];
    for (let cursor = 0; cursor !== null && cursor !== undefined;) {
      const page = await mcp.call(tool, { ...args, cursor, limit: PAGE });
      if (!Array.isArray(page?.[key])) throw new Error(`T3 Code ${tool}: unexpected answer`); // never read as "nothing there"
      all.push(...page[key]);
      cursor = page.nextCursor;
    }
    return all;
  }
  async function lookup() {
    const [projects, capabilities] = await Promise.all([pages('t3_project_list', {}, 'projects'), mcp.call('orchestrator_capabilities')]);
    if (!Array.isArray(capabilities?.providers)) throw new Error('T3 Code orchestrator_capabilities: unexpected answer');
    return {
      at: clock(),
      projects: new Map(projects.map((p) => [p.id, p])),
      drivers: new Map(capabilities.providers.map((p) => [p.providerInstanceId, p.driverKind])),
    };
  }
  async function read(threadId) {
    const { thread } = await mcp.call('t3_thread_read', { threadId, limit: 1, runLimit: 1 });
    // Only an explicit thread_not_found means deletion. Never bind or retire from another thread's reply.
    if (thread?.threadId !== threadId) throw new Error('T3 Code t3_thread_read: unexpected thread');
    return thread;
  }

  // Every unsettled thread T3 lists as one, with what only a read of the thread says (its worktree, its branch,
  // whether a request waits for a person): read when the thread is new, changed (its time or its status moved), or
  // waiting in its run. All or nothing.
  // `keep`: bound thread ids of persistent agents (relaunch_on_exit true) that survive being settled in T3 (PR
  // merge, idle settle, sidebar tidy); if not in the unsettled list, read directly and kept while not archived or
  // deleted, so their agent and t3-thread channel stay live for the next prompt.
  // T3 keeps two kinds of thread out of its own lists, and so they are no agents: the threads of an agent's
  // subagents (unless `subagents`), and the agent steps of workflow runs, which this surface marks only by who
  // made them (the environment itself: `system`, on the `server`).
  async function observe({ keep = [] } = {}) {
    const threads = await pages('t3_thread_list', { allProjects: true, settled: false, includeSubagents: s.subagents }, 'threads');
    const shown = threads.filter((t) => (s.subagents || t.relationshipToParent !== 'subagent') && !(t.createdBy === 'system' && t.creationSource === 'server'));
    const listed = new Set(shown.map((t) => t.threadId));
    const extraIds = [...new Set(keep)].filter((id) => typeof id === 'string' && id && !listed.has(id));
    const kept = (await Promise.all(extraIds.map(async (id) => {
      try {
        const thread = await read(id);
        return thread.archived ? null : thread;
      } catch (e) {
        if (e.failure?.code === 'thread_not_found') return null;
        throw e;
      }
    }))).filter(Boolean);
    const keptIds = new Set(kept.map((t) => t.threadId));
    const allShown = [...shown, ...kept];
    if (!lookups || clock() - lookups.at > LOOKUP_MS
      || allShown.some((t) => !lookups.projects.has(t.projectId) || !lookups.drivers.has(t.providerInstanceId))) lookups = await lookup();
    for (const id of [...details.keys()]) if (!listed.has(id) && !keptIds.has(id)) details.delete(id);
    const at = (t) => `${t.updatedAt} ${t.status}`;
    for (const t of kept) details.set(t.threadId, { at: at(t), thread: t });
    await Promise.all(shown.filter((t) => t.status === 'waiting' || details.get(t.threadId)?.at !== at(t))
      .map(async (t) => details.set(t.threadId, { at: at(t), thread: await read(t.threadId) })));
    const known = new Map([...details].map(([id, d]) => [id, d.thread]));
    return { instances: toObserved(allShown, { details: known, projects: lookups.projects, drivers: lookups.drivers, keepSettled: keptIds }) };
  }

  // What became of bound threads that are no longer listed: settled, archived, deleted, or nothing an owner did.
  async function fate(ids) {
    const entries = await Promise.all(ids.map(async (id) => {
      try { return [id, fateOf(await read(id))]; } catch (e) {
        if (e.failure?.code === 'thread_not_found') return [id, fateOf(null)];
        throw e;
      }
    }));
    return Object.fromEntries(entries);
  }

  return {
    id: environmentId,
    where: `t3code=${s.url} environment=${environmentId}`,
    observe, fate,
    channel: (inst) => ({ type: 't3-thread', config: { environment_id: environmentId, url: s.url, thread_id: inst.id, ...(s.home && { home: s.home }) } }),
    linkValues: (inst) => ({ environment_id: environmentId, thread_id: inst.id, project_id: inst.workspace_id }),
  };
}

async function open({ settings: s, cfg, log, on }) {
  const file = cfg.host_credential_file;
  let credential = null, read = { mtime: -1 }, warned = 0, environmentId = null;
  // The sign-in as the file has it now: `rostr-node login` replaces it under a running loop.
  function current() {
    let mtime = null;
    try { mtime = fs.statSync(file).mtimeMs; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (mtime !== read.mtime) { read = { mtime }; credential = mtime === null ? null : readCredential(file); }
    if (!credential) throw new Error(`not signed in to ${s.url}: run \`rostr-node login --config ${cfg.file}\``);
    // A sign-in to another environment at this address (T3 Code set up anew) is another host: the node starts over as its.
    if (environmentId && credential.environment_id !== environmentId) on.closed(`${s.url} is now environment ${credential.environment_id}, no longer ${environmentId}`, true);
    const left = credential.expires_at ? Date.parse(credential.expires_at) - Date.now() : Infinity;
    if (left <= 0) throw new Error(`the sign-in to ${s.url} ran out on ${credential.expires_at}: run \`rostr-node login --config ${cfg.file}\``);
    if (left < WARN_BEFORE_MS && Date.now() - warned > 24 * 3600_000) {
      warned = Date.now();
      log(`the sign-in to ${s.url} runs out on ${credential.expires_at}: run \`rostr-node login --config ${cfg.file}\` before then`);
    }
    return credential;
  }
  const client = mcpClient({ url: `${s.url}/mcp`, token: () => current().access_token, clientInfo: clientInfo() });
  // a sign-in the environment no longer takes (revoked there, or the environment was set up anew) says what to do
  const mcp = { call: (...args) => client.call(...args).catch((e) => {
    if (e.code === 'unauthorized') e.message += `: run \`rostr-node login --config ${cfg.file}\``;
    throw e;
  }) };
  // The environment need not run when the client starts: a pass fails until it answers (the node goes stale, then
  // offline), and which environment it is was written down at the sign-in.
  environmentId = current().environment_id;
  const versions = {};
  try { versions.t3code = String((await mcp.call('t3_environment_read')).serverVersion); } catch (e) { log(`T3 Code at ${s.url} does not answer yet: ${e.message}`); }
  return { ...hostOver(mcp, { settings: s, environmentId }), versions };
}

module.exports = {
  type: 't3code', traits, placeholders: ['environment_id', 'thread_id', 'project_id'],
  template: 'url = "http://localhost:3773"     # the environment\'s own address (T3 Code: Settings → Environments → Copy MCP URL, without /mcp)\n',
  settings, open, login, hostOver,
};
