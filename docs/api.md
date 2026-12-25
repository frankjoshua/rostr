# API

The full contract is [`openapi.yaml`](../openapi.yaml) (OpenAPI 3.1), also served by the server at
`GET /openapi.yaml`; `server/openapi.test.js` checks the server against it. In short:

| | |
|---|---|
| `GET /v1/me`, `GET/POST /v1/spaces` | the caller; spaces |
| `GET/PUT /v1/me/preferences/:app` | your own settings for one app |
| `GET/POST /v1/agents`, `GET/PUT/PATCH /v1/agents/:ref`, `POST /v1/agents/:ref/retire`, `POST /v1/agents/:ref/rebind`, `POST /v1/agents/adopt` | agents (`:ref` is an id or a unique name); `reports_to` is set on create, PUT or PATCH; `rebind` moves an existing agent onto an observed instance |
| `GET/PUT /v1/settings/sleep-after`, `GET/PUT /v1/spaces/:ref/sleep-after`, `POST /v1/agents/:ref/wake` | read or set the global or per-space sleep policy; wake one agent |
| `GET /v1/agents/:ref/contact[?type=]` | how to reach an agent |
| `POST /v1/agents/:ref/channels`, `PUT/DELETE /v1/agents/:ref/channels/:id` | configured channels |
| `GET/POST /v1/nodes`, `GET /v1/nodes/:id` | computers, each with its `host` (what it serves and what rostr can do there, see [Hosts](overview.md#hosts)); enrolment returns the node token once |
| `GET/POST /v1/schedules`, `GET/PATCH/DELETE /v1/schedules/:id` | independent schedule inventory; registry writes only, never native scheduler control |
| `POST /v1/principals`, `PUT/DELETE /v1/principals/:id/tailscale`, `POST/DELETE /v1/tokens`, `GET/POST/DELETE /v1/grants` | people, services, Tailscale logins, tokens, grants |
| `GET /v1/events[?since=&before=&space=&agent=&limit=&order=desc]`, `GET /v1/stream[?since=]` | the event log (oldest first from `since`; `order=desc`: newest first); Server-Sent Events of the same, plus live `usage` frames (deltas, not stored) |
| `GET /v1/usage[?from=&to=&space=&agent=&node=&by=&limit=&cursor=]` | token usage and cost summed per `by` keys (default per agent, last 24 h) |
| `GET /v1/limits` | usage limits of the provider accounts signed in on your computers |
| `GET /v1/node` | the nodes' WebSocket (node tokens only) |
| `GET /health`, `GET /metrics`, `GET /`, `GET /openapi.yaml` | health, Prometheus metrics, status page, this contract (no token) |

**Your preferences.** `GET /v1/me/preferences/dashboard` returns `{revision, updated_at, value}` or 404
if you have not saved anything yet. Replace `dashboard` with an app name matching `^[a-z][a-z0-9_-]{0,31}$`.
Even a viewer can save their own preferences. All sign-ins and tokens for one principal share its settings,
so use separate principals for separate people. No preference changes appear in the event log.

`PUT` to the same URL with `{"value":{"theme":"dark"}}` saves the whole document. `value` is an opaque
object, at most 64 KiB as compact UTF-8 JSON. Omit `If-Match` to create it (revision 1). To replace it,
send the revision you read, e.g. `If-Match: 1` (also accepts `"1"`). Each save returns the document with
its new revision and UTC update time. If another device saved first, the server returns 409 with the
current `revision`, `updated_at` and `value` alongside `error` and `detail`. Merge or ask the user before
writing with that revision. An update with `If-Match` on a document that does not exist returns 404.

**Reports to.** Each agent may name one agent or person it reports to, in any space. It only describes;
it grants nothing. Setting it needs `operator` on the agent and a target you can see: a live agent that
does not already report to this one (directly or through others), or a person with a grant on the
agent's space. Agent views show `reports_to` as `null`, `{type: "agent", principal_id, agent_id, name,
space, retired}`, `{type: "person", principal_id, name}`, or `{hidden: true}` for an agent you cannot
see. A node registering a worktree's agent links it to the agent the worktree's label names, or the one in its
repo's main checkout, and links its agents in a worktree that have none.

**Relaunch on exit.** `relaunch_on_exit` (default true) says what an agent's program ending means. True: the
client relaunches it (after a 20 s hold when its pane stays open). False: when its program ends while herdr runs and
the client watches (it quits and its pane stays, or its pane dies with herdr announcing `pane.exited`), the client
retires it (`agent_retired` reason `exited`) and never relaunches it. A herdr stop, kill or restart, or an end the
client did not watch, brings every agent back either way. Agents a node registers by itself start with false;
agents made with `POST /v1/agents` or adopted through the API start with true. Change it with `rostr agent edit
<ref> --relaunch|--no-relaunch`.

**Expiration.** An agent's optional `expires_at` is an absolute date, not an inactivity timeout or a lease.
It defaults to `null` (no expiration). API create, PATCH, PUT and adoption accept an ISO timestamp with a
timezone and store UTC; PATCH omission keeps the date, `null` clears it, and PUT omission resets it to null.
The CLI uses `--expires`, for example:

```bash
rostr agent add --space work --name review-task --kind omp --node <node-id> --profile omp --cwd ~/src/app --expires 2026-12-01T18:00:00Z
rostr agent edit review-task --expires 2026-12-02T18:00:00Z
rostr agent edit review-task --expires none
```

At or after the deadline the client closes the agent's verified pane, even when the program is working,
and reports cleanup; the server retires it with reason `expired`, keeping its history. It is never launched
again. This explicit date is permission to stop that agent, not a guess from activity or its reports-to link.
Ordinary `agent retire` still leaves a running pane alone.

Cleanup happens on a client pass (normally within 10 s when herdr is available), not at a guaranteed
real-time instant. It uses the client's clock and latest received configuration, including its cache while
offline; keep computer clocks accurate and extend or clear dates before they expire. An expired cached
agent is not relaunched at startup. With the computer or herdr stopped, cleanup waits until the client runs.
Expired agents with no remaining pane are retired without closing anything. Conflicts and panes whose
identity cannot be verified are not closed automatically; cleanup failures are retried and reported.
Other panes and shared workspaces stay intact. Expiration requires an updated client on that computer.
Large cleanup batches keep processing herdr events and configuration updates between agents.

**Idle sleep.** `rostr sleep-after` prints the server setting. Set it with `rostr sleep-after 24h`
(also `90m`, `3d`, or any positive whole number followed by `s`, `m`, `h` or `d`). Settings reach connected
nodes by the next pass without a restart. A signed-in caller can read the policy; changing it requires the
bootstrap server owner with manage scope or operator access on every space. Agent-only and node-only grants
do not qualify.

The default is `off`: it stops new sleeps everywhere, including spaces and agents with their own durations. When the global
setting is on, a space (`rostr sleep-after --space <slug>`) or an agent may use its own duration, `never` to opt out, or
`default` to inherit (precedence: global off > agent override > space override > global default). Changes to the
policy do not automatically wake agents already asleep. In the API use `{"sleep_after":null}` for global `off`
or space/agent `default`. Agent create, PUT and PATCH accept the per-agent field; PATCH omission leaves it alone and
PUT omission resets it to the default.

Only enabled, unexpired **omp** agents in verified, unfocused panes can sleep. They need resume enabled and a
recorded session that matches the pane. A configured Buzz channel or a running background job prevents sleep.
The agent must be `idle` or `done`, with enough time elapsed since its latest live status change, session-file
write or wake (its creation time if none is known). Focused, working, blocked, exited and unknown panes and other
agent kinds do not sleep. rostr records the decision and detaches configured channels before ending omp. It
keeps the pane, name, session, bindings and channel configuration. Restarts restore the sleep screen, not omp.

Type or paste into the sleep screen and press Enter, or press Enter alone. The screen waits one second after
Enter without further input so a multiline paste can arrive whole. The node only forwards what was typed
into that pane, as the first message of the resumed session; it does not send a prompt of its own. This wake
works with the server unreachable. For remote contact, confirm the sleep screen is still running in the
foreground before using `send_text` or `submit` from `rostr contact`; never send raw input to an unverified
pane. An operator can instead use `rostr agent wake`, wait for the live omp agent, and use normal `herdr agent
prompt`. Wake is a no-op if already awake and does not enable a disabled agent. `Ctrl-D` does not close a valid
sleep screen. Wake the agent before changing its node, kind or folder, disabling resume, or adding a Buzz channel.

Expiry still closes the verified pane and retires the agent; disabling still means do not launch.
Conflicts are not resolved automatically. Agent views include `sleep_after`, `asleep_at`, `idle_since`,
`sleep_reason` and `last_wake_at`. The event log records `slept` (`idle <duration>`), `woke` (`input`,
`operator`, `activity` or `policy_changed`) and `sleep_after_changed` (old and new global or space policy).

**Links.** Agent views carry `links`: name → URL, the `[links]` templates of the agent's node filled for its bound
pane (e.g. `web` → a web terminal on that pane; see [Configuration](configuration.md)), `{}` when it has no bound pane.
A host may give links of its own, which a template of the same name replaces: in T3 Code `web` opens the thread.
They change with the pane: a client that refetches agents on `address_changed`, `status_changed` and `links_changed`
(links that change while the agent keeps a pane, e.g. after the node restarted with other templates) stays current.

**Tokens.** Agent views carry `tokens`: `[{source, name, text}]`, the display-only metadata tokens of its bound
pane's herdr workspace and of the pane itself (plugins write them with `herdr workspace|pane report-metadata --source
<plugin> --token name=text`), relayed uninterpreted for clients to show, e.g. as badges; `[]` when there are none or no
bound pane. herdr merges tokens across plugins and does not say which plugin wrote one, so `source` is where rostr
read them: `herdr-workspace` or `herdr-pane` (a name set at both levels shows twice). Sorted by (source, name), at
most 16 per source (the first 16 by name), so 32 in all; names match `^[a-z][a-z0-9_-]{0,31}$`, `text` is
at most 120 code points and kept byte-exact (icon-font glyphs included); others are dropped. A change while the agent
keeps its pane is `tokens_changed`. Workspace tokens reach rostr within seconds (herdr announces them); pane tokens,
like agent status, on the node's next pass (at most 10 s). In T3 Code the tokens are the thread's own, with source
`t3-thread`: `pr` (its linked pull request and state), `branch`, `mode` and `snoozed`.

**Inference.** Agent views carry read-only `inference`, null without usable metadata for the bound agent's
current kind/session. Otherwise it contains independent nullable `model` and `effort` observations:

```json
{
  "model": {
    "id": "gpt-6.1-sol",
    "provider": "openai-codex",
    "source": "omp-response",
    "reported_at": "2026-10-23T12:00:00.000Z"
  },
  "effort": {
    "configured": "auto",
    "level": "high",
    "source": "omp-thinking",
    "reported_at": "2026-10-23T11:59:00.000Z"
  }
}
```

Which of these a host can report at all is its `reads` (see [Hosts](overview.md#hosts)): in T3 Code the `model` is the
thread's (source `t3-thread`) and `effort` is never known.

These are **last-reported facts**, not a guarantee of the next selected model or current provider compute.
`configured` is an explicit selector, `level` the reported level; either may be null. `auto` and its resolved
level stay separate. Missing effort is unknown, never assumed off/fixed; an explicitly reported `off` is retained.
Model ids/providers are raw identifiers, not universal family/quality/cost classes. No OMP opaque lineage token
is persisted. An observed provider with an unknown model id is kept; absent data falls back only to the
known runtime kind (`omp`, `claude`, `codex`, …), not an invented model or provider.

The node reads existing main-session metadata; no agent/Herdr modifications or extra hooks are installed.
OMP uses primary default/temporary model selections, main responses and thinking changes on the last
appended branch. Helpers, advisors, subagent files and workload-role assignments do not set the main model.
Claude Code uses main assistant model/provider fields and explicit top-level effort when present. Codex uses
reported session provider and turn-context model/effort, including custom providers. Older formats can leave
fields unknown. Each observation carries its source and nullable source timestamp; a missing timestamp is not
replaced with the collector's current time.

Inference requires an exact live session reference; the newest file in a folder and launch/global defaults
are not evidence. A pane/kind/session change cannot inherit another session's metadata. Separate incremental
cursors under `usage.json.inference` bootstrap existing idle sessions without resetting or recounting usage;
catch-up shares the bounded usage-read budget and may temporarily report null. A last line still being written
leaves the last reported value in place; oversized or corrupt data and unreadable or missing session files
remain unknown. Claude Code API-error lines (model `<synthetic>`) are ignored. A pass without a live session
reference reports null but keeps the read position for that session's return. OMP ancestry recovery is bounded; an in-memory-only
idle tree-pointer move is invisible until a journal entry is appended. No message content or paths enter
the inference payload. `inference_changed` reports semantic changes; timestamps alone do not emit events.
The dashboard refreshes on those events and normal polling. Inference is observed state, not a writable
agent setting, and never appears in node desired state.

**Usage.** `GET /v1/usage` sums hourly buckets in `[from, to)` for agents you can see, including retired
ones. Group by any comma list of `agent`, `space`, `node`, `role`, `name`, `model`, `hour` and `session`.
Without `limit` you get all groups or HTTP 400 `too_many_rows` if more than 10000 match.

To page through even a single busy hour, start with e.g. `GET /v1/usage?by=agent,session&limit=1000`.
Repeat the query with `cursor` set to the last response's `next` until `next` is null. Keep the same
filters and grouping; `limit` (1–10000) is required on each page but may change. Pages use the first
page's time window even when you omit `from` and `to`. This is not a snapshot: usage and access can
change between reads. A cursor is valid only for that principal and query until the server restarts;
on an invalid cursor (400 `bad_request`), start again from the first page.

**Artifacts.** Agent views carry `artifacts`: an ordered list of `{url, metadata}` records, default `[]`.
Each `url` is an absolute http(s) URL of at most 2048 characters. `metadata` is a free-form JSON object;
omitted metadata becomes `{}`. Nested objects, arrays and any metadata keys are kept as supplied.
The records belong to the agent, not its current pane: they survive node disconnects, relaunches and retirement.
Everyone who may see the agent can read them; the target URL still decides its own access.
Set them on create, PUT or PATCH with the usual `operator` permission. A supplied list replaces the whole
list, `[]` clears it, an omitted field on PATCH leaves it alone, and an omitted field on PUT resets it to `[]`.
Changes use the existing `agent_changed` event (`data.changes.artifacts` has `old` and `new` arrays).
rostr stores only pointers and metadata; it never fetches, uploads, publishes or discovers artifact content.

```bash
rostr agent edit reviewer --artifacts '[{"url":"https://example.net/artifacts/report/","metadata":{"title":"Report","kind":"html","tags":["experiment"]}}]'
rostr agent show reviewer --json
rostr agent edit reviewer --artifacts '[]'
```

**Limits.** `GET /v1/limits` lists the provider accounts (subscriptions) signed in on the computers whose
[`[[limits]]`](configuration.md) are set, each with its `windows`: what share of a limit is used (`used_percent`, which may
pass 100), for which `tier`, and when it resets. You see the accounts of nodes you own or hold a grant on; seeing an agent
on a node is not enough. An account signed in on several of them is one entry naming all of them in `nodes`, with the
newest figures. `state` is `ok`, `signed_out` (someone must sign in again) or `unavailable` (signed in, no limits
reported); `windows` is empty unless it is `ok`. `label` is the masked email: the full one never leaves the computer.
The figures are as last read, also while a node is away: check `observed_at`. New figures append no event.

**Current status.** `status_since` is when the displayed `status` began, in server time. It survives
event pruning. On upgrade rostr uses retained transitions, falling back to creation when none is known.
`node_offline` starts at the ten-minute silence threshold, not when the next check happens. Coming back
starts a new interval; a brief disconnect that never went offline does not.

**Current session.** Match `current_session` and the agent id against `session` and `agent_id` from
`GET /v1/usage?by=agent,session`. Use the bound instance's session even before it is recorded for resume.
Without a reference, an updated node can report the session its usage reader located by folder, even
when no new usage arrived. This never sets `session_id` (the saved resume reference) or inference.
The saved session is used when the reader uses it or the agent sleeps. The result is last-known while
the node is away and null for unknown, unbound, exited or retired agents. Don't infer it from billing hours.

**Last active.** Agent views carry `last_active_at`: now while the agent is `working`, else the time of its latest `status_changed` to or from `working`, `null` when none is left in the event log.

**Rebinding across hosts.** `POST /v1/agents/:ref/rebind` (`rostr agent rebind <ref> --node <id> --instance <instance id>`)
moves an existing live, awake agent onto any observed instance—including onto a host that cannot launch
(such as T3 Code) and back onto a launching host—without losing its id, space, `reports_to`, tags, notes,
artifacts, expiration, flags, grants or event history. The caller needs `operator` on the agent and placement
on `(space, node)`. When the instance is already bound to another live agent (for example, auto-registered
by `[register]`), pass `takeover: true` (`--takeover`; requires `operator` on the bound agent and refuses if
it is asleep): rostr atomically retires the duplicate (`agent_retired`, `cause: "rebound"`, `reason: "taken_over"`,
`into: <agent id>`), binds the surviving agent and transfers the duplicate's live observed channels on that node
when verified in the latest fresh observation. Both nodes receive updated desired state over WebSocket
(`agent_rebound`). The old instance stays observable for rollback without being automatically registered again.

For a guarded move, use `takeover_registered: true` instead of `takeover`: only a nonpersistent agent the node
registered for this instance in the same space can be replaced. Missing registration history fails closed.
`expect_cwd` requires the observed folder to match, a live target seen within 90 seconds on an online node,
and an accepted space and launch profile. Set `relaunch_on_exit: true` to make the agent persistent in the same
transaction. Rebinding the same instance is a 200 no-op unless changing this flag.

**Events** (`GET /v1/events`, `GET /v1/stream`): agent changes (`agent_created`, `adopted`, `agent_changed`
(with `by: "node"` when a node made the agent follow its instance), `agent_rebound`, `agent_retired`, `agent_restored`,
`reports_to_changed` with `{old, new}` principal ids and `by: "node"` when a node set it,
`session_recorded`), channels (`channel_*`, `address_changed`; `address_changed`, `channel_attached`,
`channel_detached` and `channel_failed` carry the channel's `label`), what nodes saw (`status_changed`,
`conflict`, `untracked_seen`, `launched`, `resumed`, `launch_failed`, `launch_refused`, `renamed`,
`relabeled`, `exited`, `links_changed` and `tokens_changed` with `{old, new, instance_id}`), nodes (`node_*`) and access
(`principal_created`, `credential_*`, `grant_*`). What a node did by itself carries `by: "node"` and a `reason`:
`adopted` with `seen` (an agent it saw running) or
`worktree` (a worktree's agent, with its manager); `agent_retired` with a `cause` as well: `owner` with `closed`
(its pane closed by hand, with `instance_id`), `worktree_removed` (with `path`) or `settled`, `archived` or
`deleted` (its T3 Code thread, with `instance_id`), `program` with `exited` (its program ended in `instance_id`,
`relaunch_on_exit` false), `deadline` with `expired`. `agent_restored` (`{instance_id, by: "node", agent}`) is
an agent its host had ended, live again under the same id because the host shows its instance again. An agent's
time in an instance always starts with a `status_changed` whose `old` is `missing`: from the report that first
shows the instance, or written right after `adopted` and `agent_restored` with the status the instance had then. An instance
is the place an agent runs in on its computer: in herdr a pane and `instance_id` its pane id, in T3 Code a thread
and its thread id.

`GET /v1/events` pages forward from `since`, oldest first; repeat with `since=<next>` until `next` stops
changing. To read backwards, start with `order=desc`, then repeat with `before=<prev>` until `prev` is
null. `before` excludes that seq and implies descending order. Keep any `since`, `agent` and `space` filters.
`limit` (1–1000, default 500) counts rows scanned before visibility filtering: even an empty page can have
a cursor. Start a live stream from the **first** descending page's `next` (highest seq scanned, or `since`
when nothing matched) so new events don't slip through. `GET /v1/stream?since=` must be a number (400
otherwise); the replay is sent in pages without blocking the server, and a reader that stops reading is
disconnected (it reconnects with `Last-Event-ID`). A credential's `last_used_at` is refreshed at most once a minute.

Who sees an event follows who may read the same thing through the API. Channel events (`channel_*`,
`address_changed`) reach everyone who may see the agent, so clients know to refetch, but carry their config,
addresses and reasons only for callers who may contact it; others get `channel_id`, `type`, `from`, `to`, `by`.
`untracked_seen` reaches only the node's owner and holders of a grant on the node. `grant_issued` and
`grant_revoked` reach only callers with `admin` on the grant's object and the principal the grant names.

### Schedules

Schedules belong to spaces, not agents. A record can have no agent target, multiple targets, an execution pool
or an external definition without a registered node. `source` identifies the scheduler (`kind`, extensible id),
native job `key`, authoritative definition `location` and opaque `locator`. Execution `placement` is separate
from the last reported executor. Locations have `kind: node|pool|external|unknown`; node locations require a
known `node_id`, pool/external locations a label, and an optional native `ref` gives them a stable authority.
Duplicate native identity (space, scheduler kind, authority and key) answers 409. Schedule ids stay stable across
placement or label edits; use a native `ref` when available rather than depending on a display label.

`enabled` is true/false/null (unknown), not a run state. `definition` retains `native`, `timezone` and `summary`
without interpreting cron or systemd. `observation` defaults to null, or carries `observed_at`, `fresh_until`,
`running_count`, `next_run_at` and a `last_run` summary (`started_at`, `finished_at`, `outcome`, `exit_code`, `location`).
Missing evidence stays null: an enabled job need not be running, a disabled job can still have an in-flight run,
and a crontab alone does not prove any invocation ran. No next trigger or outcome is computed from a definition.
Timestamps normalize to ISO UTC. Freshness is `unknown` without an expiry, `fresh` before `fresh_until`, and
`stale` at/after expiry. Offline sources retain their last-known records and values; stale does not mean disabled,
deleted or failed. The dashboard updates derived freshness on its regular refresh.

Viewer/operator **space** grants govern reads/writes; agent or node grants alone do not grant schedule access.
Only visible target ids appear in `execution.agent_ids` and `agents`; `hidden_agent_count` accounts for omitted
associations. Target writes accept visible ids or unique live names. Minimal PATCHes preserve omitted targets,
including hidden ones. A supplied `agent_ids` array deliberately replaces the full association list; do not
echo a filtered viewer projection when editing targets.

PATCH merges individual `source`, `definition` and `execution` fields. Location/placement, `locator`, `metadata`
and `observation` are replacement values, not recursive merges. `metadata` is free-form JSON; source locators
are opaque. Senders must store safe projections, not credentials, raw commands or environment values; rostr
does not scan arbitrary metadata for secrets. `created_by`/`updated_by` identify registry writers, while
observation timestamps describe source evidence. The scheduler still owns its original configuration.

```bash
rostr schedules --space work --source cron --freshness unknown
rostr schedules --agent reviewer --json
rostr schedule show <schedule id> --json
rostr schedule add --config '{"space":"work","name":"Hourly check","source":{"kind":"cron","key":"alice:hourly-check","location":{"kind":"external","label":"workstation","ref":"workstation:user:alice"}},"enabled":true,"definition":{"native":"0 * * * *","timezone":"UTC","summary":"Runs an existing check"}}'
rostr schedule edit <schedule id> --config '{"metadata":{"purpose":"Local maintenance"}}'
rostr schedule rm <schedule id>
```

`GET /v1/schedules` filters by `space`, `source` (kind), `location` (definition node id/label/ref), visible
`agent` ref and `freshness`. The CLI has the same flags. `GET /v1/schedules/:id` returns the full safe record.
`DELETE /v1/schedules/:id` (`rostr schedule rm`, operators of the space) removes rostr's record and nothing else.
Changes publish `schedule_created`/`schedule_changed`/`schedule_removed` with id/name and changed field names only: no raw
configurations, metadata or target identities in events. Moving spaces refreshes both audiences without
disclosing the new name to the old audience. Schedule records are not sent to nodes as desired state and do
not affect `/health` or metrics. Collection and execution are separate from this inventory feature; an empty
list means no visible inventory has been registered, not that the computer has no cron jobs or timers.
