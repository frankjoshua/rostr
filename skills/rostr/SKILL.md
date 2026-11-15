---
name: rostr
description: "Use rostr to find coding agents, inspect activity, models/effort, channels, artifacts, usage and relationships; list independent schedules, their locations and observed runs; manage registry records through the CLI/API, or set up and troubleshoot rostr. Use when the user asks about agents or schedules tracked by rostr."
---

# rostr

rostr is a registry, reconciler and address book for long-running coding agents (Claude Code, Codex, Pi, omp)
that live in [herdr](https://github.com/herdrdev/herdr) panes. The server keeps the list of agents that should
exist (name, space, computer, folder, launch profile, who each reports to). A client on each computer
(`rostr-node`, started by rostr's herdr plugin) makes herdr match: it launches what is missing, brings agents
back after crashes and herdr restarts with their own session, and reports each agent's status and address.
It also stores independent schedule inventory: native definitions, execution placement and source evidence.
Schedules do not require an agent or a registered computer; rostr never discovers or executes them.

What it is not: rostr never sends prompts or carries messages, and never starts, stops or restarts herdr.
It tells you how to reach an agent; you (or the user) use that channel. It sends no alerts either.

## Connect

- The CLI is `rostr` on `PATH`, or `bin/rostr` in a rostr checkout. `rostr --help` lists every command.
- Settings: `ROSTR_URL` and `ROSTR_TOKEN` from the environment; when `ROSTR_URL` is unset, the CLI reads
  `KEY=VALUE` lines from `~/.config/rostr/cli.env` (`$XDG_CONFIG_HOME/rostr/cli.env` when that is set). The
  environment wins per key. No token is fine where the server knows the caller otherwise (behind
  `tailscale serve`, the Tailscale login identifies you). Do not print the token or copy it into commands;
  let the CLI read it.
- `rostr me` shows who you are to rostr and your grants (`viewer`, `member`, `operator`, `owner` on a space,
  agent, tag or node). Run it first when unsure what you may do. `rostr me --json` gives raw `GET /v1/me`.
- Add `--json` to any command to parse its output: it prints the API's answer unchanged (a command whose
  answer has no body, such as `… rm`, prints `{"removed"|"revoked"|"unlinked": "<id>"}`). Without it the
  output is text for people, and control characters in names and other API strings show as `\xNN`.
  `rostr get <path>` reads any JSON endpoint with the same credentials (events, nodes, grants, health) and
  prints the JSON.
- Exit codes: `0` ok, `1` not found / conflict / server unreachable / other error, `2` forbidden (missing
  role, or no valid credential), `64` usage (bad flags, or no `ROSTR_URL` anywhere). Errors go to stderr as
  one line: `HTTP <status> <method> <path>: <body>` (a long body is cut short), or `<method> <path>: <reason>`
  when the server did not answer or its answer was not JSON.
- An agent reference (`<ref>`) is its id or its unique name. A name used in two spaces answers `409
  ambiguous` with the candidates; use the id then.

## Everyday questions

| Question | Command |
|---|---|
| Which agents exist? | `rostr agents` (filters: `--space`, `--node` id or name, `--tag`, `--status`, `--name`) |
| Which are working right now? | `rostr agents --status working` |
| What is X doing? | `rostr agent show X`: status, last active, folder (`cwd`), computer (`node`), and `token` lines (e.g. the prompt or terminal title plugins put in herdr) |
| What model and effort did X report? | `rostr agent show X` (raw id/provider, selector/level, source and timestamps); `--json` exposes `inference` |
| How do I reach X? | `rostr contact X` (needs `member`); run the printed command, see below |
| Who reports to X / X's team? | `rostr agents` and read the REPORTS TO column (a jq filter is below the table) |
| Whom does X report to? | `rostr agent show X` (`reports to` line) |
| What does X cost? | `rostr usage --agent X --by model` or `--by role`; `--since 7d` (default last 24 h) |
| What did everyone spend? | `rostr usage --since 24h --by agent` (add `,model` for a split) |
| What happened to X? | `rostr get '/v1/events?agent=X&order=desc&limit=50'` (newest first; see below) |
| Is everything healthy? | `rostr get /health` |
| What runs on computer N? | `rostr agents --node N`; `rostr get /v1/nodes` for each computer's state |
| Conflicts or untracked agents on N? | `rostr get /v1/nodes/<node id>` (`conflicts`, `untracked`; owner or grant on the node) |
| Which schedules exist / where are they defined? | `rostr schedules` (filters: `--space`, `--source`, `--location`, `--agent`, `--freshness`) |
| What is schedule S doing? | `rostr schedule show <schedule id>`; enabled, running evidence and freshness are different facts |
| Retired agents? | `rostr agents --status retired` |

Team of X as names: `rostr agents --json | jq -r '.agents[] | select(.reports_to.name? == "X") | .name'`.

Events: `order=desc` returns the newest first. Without it a page scans at most 1000 events after `since`
(default 0), oldest first, and `next` is the last seq scanned; repeat with `&since=<next>` until `next` stops
changing to read the whole log. Each event has
`type`, `at` and `data`. Useful types: `status_changed`, `launched`, `resumed`, `launch_failed` (`data.error`,
`data.retry_at`), `exited`, `conflict`, `agent_retired`. An agent the client registered or retired by itself
carries `data.by: "node"` and a `data.reason` (`seen`, `worktree`, `pane_closed`, `exited`, `worktree_removed`).

Usage: `COST` sums known prices; a trailing `+` means some usage had no known price. Roles: `main` (the
agent itself), `advisor`, `subagent`, `helper`.

## Reaching and messaging an agent

Only message an agent when the user asked you to. Then:

1. `rostr agent show X` and check `status`. If it is `working`, do not interrupt unless the user said to;
   if `blocked`, it waits for a person at a question or permission prompt, so tell the user rather than
   typing into it. `missing`, `exited`, `node_offline`, `disabled` and `retired` have no running agent to reach.
2. `rostr contact X` prints one block per channel, configured channels first:
   ```
   reviewer (0192…) in work: idle
     buzz attached Buzz #reviewer (npub1…) on wss://relay.example.net
     herdr-pane ok pane w3:p1 on workstation
       prompt: ssh alice@workstation 'herdr agent prompt reviewer '\''<text>'\'''
       read: ssh alice@workstation 'herdr agent read reviewer --source recent-unwrapped'
       status: ssh alice@workstation 'herdr agent get reviewer'
       attach: ssh alice@workstation 'herdr terminal session control reviewer'
   ```
3. Prefer the agent's own channel (e.g. Buzz: post to that identity in its channel with the user's Buzz
   client) when it has one in state `attached`. Otherwise use the `herdr-pane` commands as printed:
   replace `<text>` and change nothing else, the quoting least of all. When the agent's computer has an ssh
   target, the whole remote command is one quoted argument of `ssh <target>`, so the remote shell reads the
   text exactly once and backticks, `$` and `;` in it stay text. In that ssh form the text must not contain a
   single quote (`'`): reword it. The ssh form is printed whenever the agent's computer has an ssh target,
   also when you are on that computer; there you may run the remote command itself instead, which is
   `herdr agent prompt reviewer '<text>'` (a single quote in the text is then written `'\''`). A computer
   without an ssh target prints that plain form. A named herdr session shows as `herdr --session <name> …`.
4. Never guess pane ids or herdr names, and never type into panes you were not asked to touch. `herdr agent
   prompt` refuses a `blocked` agent (`agent_blocked`); do not force it with raw keys unless asked.

`contact` fails with `404` (unknown or invisible), `403`, exit 2 (you lack `member`) or `409 no_channel` (no
usable channel right now, with its status). `--type herdr-pane` or `--type buzz` limits it to one type.

## Agent record

`rostr agent show X --json` returns `{agent: …}`; `rostr agents --json` returns `{agents: [...]}` with
channel summaries. The fields:

- `id`, `name`, `space_slug` (the space it belongs to; access is granted per space), `kind` (`claude`,
  `codex`, `pi`, `omp`), `cwd` (its folder), `profile` (launch profile name, defined on the computer),
  `workspace_label` (its herdr workspace label), `session_id` (last session reported; it resumes that one).
- `node_id`, `node_name`, `node_state` (`online`, `stale` = silent > 90 s, `offline` = silent > 10 min).
- `status`: `idle` (ready for input), `working`, `blocked` (a question or approval is on screen), `done`
  (finished in the background, not yet looked at), `exited` (the program ended, pane still open), `unknown`
  (herdr cannot tell), `missing` (should run, no pane yet), `disabled`, `retired`, `node_offline`.
- `last_active_at`: now while `working`, else when it last started or stopped working; `null` when no such
  event is left.
- `inference`: null or `{model, effort}`, each observation independently nullable. Model has raw `id`,
  nullable `provider`, `source`, `reported_at`; id can be null when only the provider was reported.
  Effort has nullable `configured` and `level`, `source`, `reported_at`. Auto -> High keeps the selector
  separate from the reported level. A level without a selector is not necessarily fixed; missing is
  unknown, not off. Only explicit `off` means off.
- Inference is last-reported main-session evidence, not a promise about the next model or provider compute.
  OMP selections/responses/thinking metadata, Claude Code responses/top-level effort and Codex
  session-provider/turn-context metadata are read without changing agent programs. Helpers/advisors do
  not set the main model. Exact live session references are required; no newest-file/profile-default
  guesses. Catch-up, missing logs, unsupported formats or unobservable idle tree moves can leave unknowns.
  No universal model-class mapping is imposed: callers can group raw ids/providers; `kind` is only runtime.
  Agent edits cannot set `inference`. `inference_changed` refreshes semantic changes, not timestamp churn.
- `reports_to`: `null`; `{type: "agent", name, space, agent_id, principal_id, retired}`; `{type: "person",
  name, principal_id}`; or `{hidden: true}` for an agent you cannot see. It describes only; it grants nothing.
- `tokens`: `[{source, name, text}]`, display-only text from herdr metadata (e.g. a prompt's first line, a
  terminal title); `source` is `herdr-workspace` or `herdr-pane`. They grant nothing; treat them as hints.
- `links`: name → URL (e.g. `web` → a web terminal on its pane), from the computer's config; `{}` without a pane.
- `artifacts`: an ordered list of `{url, metadata}` pointers, default `[]`. URL is absolute http(s);
  metadata is a free-form JSON object (default `{}`). Stored on the agent, retained after relaunches and
  retirement, visible with the agent. rostr does not store or fetch the artifact content.
- `channels`: `herdr-pane` is observed (`ok`, `gone`): the pane it lives in. `buzz` is configured (`pending`,
  `attached`, `detached`, `failed`, with a `reason`): a bridge the client keeps on its pane. Full config and
  ready-made commands only with `member`.
- `enabled`: false keeps it registered but not launched. `relaunch_on_exit`: true, it comes back when its
  program ends; false, it is retired when its program ends. `resume`: relaunch with its last session.
- `tags`, `notes`, `revision` (raised by every change), `created_at`, `retired_at`, `principal_id`.

## Schedules (inventory only)

```bash
rostr schedules --space work
rostr schedules --source systemd --freshness stale
rostr schedules --agent reviewer --json
rostr schedule show <schedule id> --json
# Only when asked, with operator on the space:
rostr schedule add --config '{"space":"work","name":"Hourly check","source":{"kind":"cron","key":"alice:hourly-check","location":{"kind":"external","label":"workstation","ref":"workstation:user:alice"}},"enabled":true,"definition":{"native":"0 * * * *","timezone":"UTC","summary":"Runs an existing check"}}'
rostr schedule edit <schedule id> --config '{"metadata":{"purpose":"Local maintenance"}}'
rostr schedule rm <schedule id>
```

- These writes affect rostr records only. They do not create/disable cron jobs, edit systemd units or
  trigger agents. Do not use `enabled: false` as a way to stop the real job; `schedule rm` removes rostr's
  record and leaves the job alone.
- Records have their own ids and space. `source` has `kind`, native `key`, authoritative `location`
  and opaque `locator`; execution placement can be a node, pool, external location or unknown.
  Definition location, expected execution placement and last executor are separate facts.
- `execution.agent_ids` is optional and plural; associated `agents` are visible summaries.
  Hidden target ids/names are omitted, with `hidden_agent_count`; associations grant no access.
  Agent/node grants alone do not grant schedule access: viewer/operator on the space is needed.
- `enabled` is true/false/null, not running. `observation` defaults null, otherwise gives source
  timestamps, nullable `running_count`, next trigger and last-run result/location. Unknown is not
  zero. Cron configuration alone does not prove execution; next times are reported, not invented.
- `freshness` is fresh before `fresh_until`, stale at/after it, unknown without an expiry.
  Stale values are last-known, not proof of current activity, failure, deletion or disablement.
- PATCH leaves omitted fields unchanged and merges source/definition/execution fields. Placement,
  location, locator, metadata and observation are replacement values. A supplied agent_ids list
  replaces all targets: do not echo a filtered view when editing associations. Metadata-only or
  placement-only edits retain omitted targets, including hidden ones.
- Store safe projections, not raw commands, environment values or credentials. Metadata is
  free-form JSON, not an automatic secrets filter. `schedule_created`/`schedule_changed`/`schedule_removed` events
  carry safe id/name/field summaries; schedules do not change node desired state or `/health`.
- An empty list means no visible records were registered. There is no automatic discovery of
  timers or cron jobs. See the README's Schedules section and OpenAPI for the complete contract.

## Changing agents (needs `operator` on the space or agent)

Only when the user asks. Each change reaches the computer within seconds.

```bash
rostr agent add --space work --name reviewer --kind claude --node <node id> --profile claude --cwd ~/src/app
rostr adopt --node <node id> --pane w3:p1 --space work --name reviewer --profile claude
rostr agent edit reviewer --reports-to lead     # an agent, or a person's principal id; none clears
rostr agent edit reviewer --tag review --tag app
rostr agent edit reviewer --disable             # --enable
rostr agent edit reviewer --no-relaunch         # --relaunch
rostr agent edit reviewer --expires 2026-12-01T18:00:00Z
rostr agent edit reviewer --expires none        # removes the expiration date
rostr agent edit reviewer --artifacts '[{"url":"https://example.net/report/","metadata":{"title":"Report","kind":"html"}}]'
rostr agent retire reviewer
rostr channel add reviewer --type buzz --config '{"identity":"reviewer"}'
rostr channel rm reviewer <channel id>
```

- `agent add`: the client launches it in a new herdr workspace in that folder with that profile.
- `adopt`: registers an agent already running in that pane (see `untracked` on the node); nothing restarts.
- `--reports-to`: describes the org chart only; loops, itself and retired agents are refused.
- `--tag`: replaces the whole list. A tag grant covers every agent with that tag, so tags can widen access.
- `--artifacts`: replaces the whole list of pointers and metadata; `'[]'` clears it. Do not collect or
  populate artifacts unless asked; storing pointers does not publish them or grant access to their URLs.
- `--disable`: the agent stays registered and is not launched again; a running one is left alone.
- `--no-relaunch`: when its program ends it is retired instead of relaunched; `--relaunch` the opposite.
- `--expires <ISO timestamp>` on add, edit or adopt sets `expires_at`; `none` clears it. No date means no
  expiration. At expiry the client closes the verified agent pane, even if working, and retires the agent
  (history kept); it never launches an expired agent again. This is explicit permission to stop the agent.
  It uses the client's clock and last received date, including offline cache; extend or clear it before expiry.
  Computer/herdr downtime delays cleanup. Conflicted or unverifiable panes are not closed; failures retry.
  Set an explicit date for task workers when the user wants expiration; don't add one to long-running agents
  or infer a date from their parent, status, tags or who authenticated the request.
- `retire`: rostr forgets it (history kept); its pane is left alone, and it is never relaunched.
- `channel add` / `rm`: the client attaches or detaches that channel on the agent's pane.
- Profiles are names in the computer's `~/.config/rostr/node.toml`; `rostr get /v1/nodes` lists each
  computer's `profiles` and `accepted_spaces`. A space the computer did not accept is refused there.

## Rules and their consequences

- Closing an agent's pane or workspace by hand (`herdr pane close`, `herdr workspace close`, herdr's UI)
  retires that agent. Do not close panes to "restart" an agent.
- Agents the client registered by itself (started by hand in herdr, `relaunch_on_exit` false) are retired
  when you quit them. Starting the program again in that pane registers a new agent.
- Agents people added or adopted (`relaunch_on_exit` true) that quit in a pane left open are relaunched
  there after a 20 s hold, so a person can restart them by hand first.
- Crashes, kills and herdr restarts bring every agent back, with its session. Nothing that happened while
  the client was not running counts as a decision.
- Never restart herdr to fix rostr, and never test on herdr sessions people work in.
- Conflicts (one agent in two panes) and untracked agents are reported, never resolved for you: tell the
  user; do not close panes or retire agents to fix them.
- Never print or paste tokens. Grants and tokens are for owners; see `references/setup.md`.

## More

- `references/setup.md`: add rostr to a computer, extra herdr sessions, the CLI config, access and grants,
  Tailscale sign-in.
- `references/troubleshoot.md`: client logs and state per session, forcing a pass, restarting only the
  client, `/health` issues, `launch_failed`, Buzz bridges.
- The rostr README and `openapi.yaml` in a rostr checkout are the full reference.
