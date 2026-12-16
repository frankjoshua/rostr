'use strict';
// T3 Code's threads → the engine's observed instances (one per unsettled thread). Pure; the fixtures in
// observe.test.js are T3 Code 0.1.13 answers. A thread is an agent for as long as it is unsettled: its id is
// also its session, its title its name, its provider's kind its kind, its project its workspace.
const { cleanTokens } = require('../../../shared/tokens');
const { cleanCwd } = require('../../../shared/clean');
const { startsHttp } = require('../../../shared/links');

const SOURCE = 't3-thread';
// A provider's driver is the kind. T3's driver for Claude Code is `claudeAgent`, and `acpRegistry` runs any agent
// that speaks ACP (which one, the provider says: the instance's profile); the others already go by the name rostr
// knows the program by.
const KIND_OF_DRIVER = { claudeAgent: 'claude', acpRegistry: 'acp' };
const kindOf = (driver) => {
  if (typeof driver !== 'string') return 'unknown';
  const id = (KIND_OF_DRIVER[driver] ?? driver).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 32);
  return id || 'unknown';
};

// Background work that holds a thread although its run ended: a command or monitor the agent waits on, or any
// subagent or background task (T3: "Other kinds always hold the thread").
const holds = (task) => task?.awaited === true || task?.kind === 'subagent' || task?.kind === 'background_task';

// thread: a t3_thread_list item; detail: its t3_thread_read `thread` when it was read (pendingRequestCount).
function statusOf(thread, detail) {
  if ((detail?.pendingRequestCount ?? 0) > 0) return 'blocked'; // an approval or a question waits for a person
  if (['preparing', 'queued', 'starting', 'running', 'waiting'].includes(thread.status)) return 'working';
  if (thread.blockedOnThreadWait === true || (thread.pendingBackgroundTasks ?? []).some(holds)) return 'working';
  // A finished turn waits for its owner's eyes, unless the owner put the thread off: T3 hides a snoozed or settled
  // thread until its time or next message, and wakes it by itself when it asks, fails or gets input.
  if (thread.status === 'completed') return thread.snoozed || thread.settled ? 'idle' : 'done';
  if (thread.status === 'failed') return 'blocked'; // as an omp provider error is
  return 'idle'; // idle, interrupted, cancelled, rolled_back
}

// Display-only facts of a thread, for clients to show as they are.
function tokensOf(thread, detail) {
  const pr = thread.linkedPullRequest;
  const state = (thread.pullRequests ?? []).find((p) => p.number === pr?.number)?.state;
  return cleanTokens([
    pr && { name: 'pr', text: `#${pr.number}${typeof state === 'string' ? ` ${state}` : ''}` },
    detail?.branch && { name: 'branch', text: String(detail.branch).slice(0, 120) },
    thread.runtimeMode && { name: 'mode', text: String(thread.runtimeMode) },
    thread.snoozed && { name: 'snoozed', text: thread.snoozedUntil ? `until ${thread.snoozedUntil}` : 'snoozed' },
    thread.settled && { name: 'settled', text: 'settled' },
  ].filter(Boolean).map((t) => ({ source: SOURCE, ...t })));
}

// threads: every unsettled thread (t3_thread_list) plus any settled persistent threads read directly; details: Map
// thread id → t3_thread_read `thread`, for those read; projects: Map project id → {title, workspaceRoot}; drivers:
// Map provider instance id → driver kind; keepSettled: Set of thread ids that stay observed while settled (archived
// threads still leave).
function toObserved(threads, { details = new Map(), projects = new Map(), drivers = new Map(), keepSettled = new Set() } = {}) {
  return threads.filter((t) => (!t.settled || keepSettled.has(t.threadId)) && details.get(t.threadId)?.archived !== true).map((t) => {
    const detail = details.get(t.threadId);
    const project = projects.get(t.projectId);
    const subagentOf = t.relationshipToParent === 'subagent' && t.parentThreadId ? t.parentThreadId : null;
    return {
      id: t.threadId,
      uid: null,
      kind: kindOf(drivers.get(t.providerInstanceId)),
      name: typeof t.title === 'string' && t.title.trim() ? t.title : null,
      cwd: cleanCwd(detail?.worktreePath ?? project?.workspaceRoot),
      status: statusOf(t, detail),
      session_id: t.threadId,
      workspace_id: t.projectId,
      workspace_label: project?.title || null,
      focused: null,
      profile: t.providerInstanceId ?? null,
      tokens: tokensOf(t, detail),
      links: startsHttp(t.link) ? { web: t.link } : {},
      inference: typeof t.model === 'string' && t.model
        ? { model: { id: t.model, provider: t.providerInstanceId ?? null, source: SOURCE, reported_at: t.updatedAt ?? null }, effort: null } : null,
      ...(subagentOf && { owner: { instance: subagentOf } }),
    };
  });
}

// What became of a thread that is no longer listed, from its own record (t3_thread_read `thread`; null: T3 no
// longer knows it). null: nothing an owner did (it is still there and open).
const fateOf = (detail) => (detail === null ? 'deleted' : detail.archived ? 'archived' : detail.settled ? 'settled' : null);

module.exports = { toObserved, statusOf, tokensOf, kindOf, fateOf, SOURCE };
