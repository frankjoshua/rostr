# How rostr works

```mermaid
flowchart LR
  subgraph computer[each computer]
    H[host: a herdr server<br/>or a T3 Code environment] -- "herdr: startup hook" --> C[rostr-node]
    C -- "host adapter: observe; in herdr also launch, rename" --> H
    C -- "channel plug-ins (e.g. Buzz bridge)" --> B[bridges]
  end
  C <-- "WebSocket: desired state ⇄ report" --> S[rostr server<br/>REST API · SQLite]
  S --> U[status page · rostr CLI · your scripts]
```

## What it does

- **Registry.** Agents, the computers (nodes) that run them, and spaces that group them. Each agent
  has a kind (`claude`, `codex`, `pi`, `omp`), a folder, a launch profile, an optional workspace label
  and the last session it reported.
- **Hosts.** A node serves one host, the system its agents run in: a herdr session, where rostr runs the
  agents, or a T3 Code environment, where it reads them. The server and the API name no host; a node says what
  its host lets rostr do. See [Hosts](overview.md#hosts).
- **Reconciler.** `rostr-node` runs next to herdr on every computer. On every herdr event it watches (panes
  detected, exited or closed, workspaces closed or renamed, workspace tokens changed, worktrees removed) and at
  least every 10 s it compares what should run with what herdr shows, then launches, renames,
  relabels or relaunches. It resumes the recorded session, or continues the newest session in the
  folder when none was recorded. An agent that quits in a pane left open is relaunched there after
  20 s, so you can restart it by hand first; an agent with `relaunch_on_exit` false is retired instead.
  Conflicts (one agent in two panes) are reported, never resolved for you. A starting client waits for the
  server's current state (up to 15 s, then uses its cached copy), so an agent retired or moved while the computer
  was off is not launched. A launch herdr never detects (a wrapper it does not know, a `kind` that is not the
  profile's program) is reported `launch_failed` and not started again while its pane is still busy. A workspace
  shared by agents whose labels differ keeps its label. One client runs per herdr session (`loop.lock` holds a
  process lock, `loop.pid` names it); `loop.log` is set aside as `loop.log.1` when a client starts and the log is over 5 MiB.
- **Registers what you start.** With `[register]` in the client's config, every coding agent it sees running
  in herdr that rostr does not know yet is registered as an agent on that computer (a worktree's agent
  reporting to the agent the worktree belongs to). It comes back after herdr restarts like any other, but
  quitting it (or its pane dying) retires it: it was yours to start, so it is yours to end.
- **Sleep and wake.** With auto-sleep enabled, idle omp agents can give up their process memory while keeping
  their pane and session. Type into the pane or use `rostr agent wake` to bring one back.
- **Address book.** `GET /v1/agents/:ref/contact` returns every channel of an agent with its state
  and, for herdr panes, runnable commands (`herdr agent prompt …` when awake, pane commands when asleep).
  For another computer the whole command is one quoted argument of `ssh <target>`.
- **Channels.** A channel type is a plug-in on the client. `herdr-pane` and `t3-thread` are observed (the
  agent's current pane, its thread). `buzz` is configured: the node runs a
  [herdr-buzz](https://github.com/frankjoshua/herdr-buzz) bridge on the agent's pane, keeps it attached across
  restarts and relaunches, and reports its state. It reads the bridge's state only through herdr-buzz's `bridge
  status <pane>` interface (herdr-buzz ≥ ad34eeb). The server stores channel settings as opaque JSON and never
  interprets them. Every channel has a `label`, one line its plug-in wrote for everyone who may see the agent
  (`w1:p1 · cio`, a thread's title), so a client shows where an agent lives without reading the settings.
- **Hand changes are kept.** The client may change what should be only from a deliberate action it
  saw in herdr: a Buzz bridge attached by hand on an agent's pane is saved as that agent's channel,
  one detached by hand is removed, an agent whose pane (or workspace) you close by hand is retired, and so
  is an agent with `relaunch_on_exit` false (every agent the client registered) whose program ends.
  Crashes and exits of other agents, herdr stops, kills and restarts, and anything that happened while the
  client was not running are never read as decisions: those agents come back.
- **Access.** Spaces hold agents. Grants give a person, a service or a claim (e.g. a Tailscale
  domain) a role on a space, a tag, an agent or a node: `viewer` (see), `member` (+ contact),
  `operator` (+ manage), `owner` (+ admin). Credentials are bearer tokens, or a Tailscale login on the
  optional Tailscale listener behind `tailscale serve`. See [Access and grants](access.md) and
  [Security model](security.md); terms are in the [Glossary](glossary.md).
- **Schedules.** Independent, space-scoped inventory records: where a schedule is defined, where it may execute,
  optional plural agent targets, native trigger text and reported execution evidence. There is no required agent
  or computer. rostr stores and lists safe projections; it never discovers, configures or runs a native scheduler.
- **Status page.** `GET /` serves a read-only page: every agent with its status, how recently it was active, channels,
  links, tokens and last-reported model/effort metadata (spaces and the agents in each ordered by most recent activity), the
  computers, copyable herdr commands, each agent's full `GET /v1/agents/:id` record as copyable JSON and the live event stream.
  The **Schedules** view groups records by definition location, with scheduler/location/search/attention filters,
  evidence-aware state labels and copyable details. Paste a token, or open through `tailscale serve` to sign in.
  The page also shows the server-wide auto-sleep setting and lists asleep agents and their sleep details.
  A link ending in `#token=<token>` signs in with that token: the fragment is never sent to the server, the page
  removes it from the address bar at once and asks before replacing a different token stored in the browser.
  The page calls the API relative to its own address, so it also works under a path prefix behind a proxy (open
  it with the trailing slash, e.g. `https://example.net/rostr/`).

## Hosts

A node serves one **host**: the system its agents run in, named in its config (`[host] type`). Where an agent
runs there is its **instance**: a herdr pane, a T3 Code thread. The node tells the server what the host lets
rostr do, and `GET /v1/nodes` shows it as `host`: `type`, `id` (which one of that type), `can`, `describes`,
`durable` and `reads`. Clients decide by those, never by the host's name; `host` is `null` until the node's
client has connected once.

| | herdr | T3 Code |
|---|---|---|
| a node is | one herdr session | one T3 Code environment (its server) |
| an instance is | a pane | a thread that is not settled |
| `can` | `launch`, `rename`, `relabel`, `close`, `sleep` | nothing: rostr only reads |
| `describes` | `rostr`: you name the agent, rostr names its pane | `host`: the agent follows its thread |
| `durable` | `false`: herdr forgets a pane that is gone | `true`: T3 keeps the thread and says what became of it |
| `reads` | `usage`, `model`, `effort` | `model` |
| agents come from | the API, adoption, `[register]`, rebind | adoption, `[register]`, rebind |
| an agent ends when | you retire it, close its pane by hand, its program ends (`relaunch_on_exit` false) or its date passes | you retire it, or settle, archive or delete its thread; its date passes |
| channels | `herdr-pane`, `buzz` | `t3-thread` |

`reads` is what rostr learns of an agent's work there: its token `usage`, its `model`, its `effort`. What a
host does not list is never reported from it, so for an agent in T3 Code no usage does not mean it spent
nothing.

**herdr** is the host the rest of this page describes unless it says otherwise.

**T3 Code.** The node reads the environment as an outside program, signed in for read-only access
([step 3](../README.md#3-add-a-t3-code-environment-optional)), at least every 5 s. Every unsettled thread T3 lists is an
instance, described by T3:

- `name` is the thread's title (two agents may share one), `kind` its provider's program (`claude`, `codex`,
  `pi`, …, `acp` for an agent T3 runs over ACP; any id, as rostr starts none of them), `profile` its provider,
  `cwd` its worktree or else its project's folder, `workspace_label` its project. The node keeps the agent
  equal to its thread (`agent_changed` with `by: node`), and the API refuses to change those five (409
  `conflict`). What rostr keeps of an agent stays yours to set: its space, tags, notes, artifacts, reports-to,
  grants and expiration.
- Status: `working` while a run is under way or background work holds the thread, `blocked` while an approval
  or a question waits for you or the run failed, `done` after a completed run, else `idle`. A snoozed thread
  whose run completed is `idle` too: you put it off, and T3 wakes it by itself when it needs you.
- `links.web` is T3's own link to the thread, `inference.model` its model, and its tokens (source `t3-thread`)
  are `pr`, `branch`, `mode`, `snoozed` and (for persistent settled threads) `settled`.
- The threads of an agent's subagents and the agent steps of workflow runs, which T3 keeps out of its own
  thread lists, are no agents. With `[host] subagents = true` a subagent's thread is one, reporting to the
  agent of its parent thread.
- Settle, archive or delete a thread and an auto-registered agent (`relaunch_on_exit` false) is retired
  (`agent_retired`, cause `owner`, reason `settled`, `archived` or `deleted`). Open a settled or archived thread
  again and it is the same agent again, with its id, history and everything rostr kept of it (`agent_restored`).
  A persistent agent (`relaunch_on_exit` true, such as one adopted or rebound onto a thread) stays live and
  keeps its `t3-thread` channel when its thread is settled (shown as `idle` with a `settled` token), so future
  prompts still reach it; archiving or deleting the thread still retires it. An agent you retire in rostr leaves
  its thread alone, and that thread is not registered again while it stays open.
- rostr starts nothing there: `POST /v1/agents` on such a node, and moving an agent to it with `PATCH`/`PUT`, answer 409
  `host_cannot_launch`. Agents come from `[register]`, `rostr adopt`, or `rostr agent rebind` (to move an existing
  agent onto an observed thread without losing its id, metadata, grants or history; `--takeover` replaces an
  auto-registered duplicate). An expiration date retires the agent and leaves its thread. There is no relaunch, sleep,
  session resume or usage metering.
- While T3 Code does not answer, the node reports nothing and decides nothing: it shows `stale` after 90 s and
  `offline` after 10 min, and its agents come back as they were when T3 does.
