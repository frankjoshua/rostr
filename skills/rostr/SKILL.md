---
name: rostr
description: "Use rostr to find coding agents, inspect activity, models/effort, channels, artifacts, usage and relationships; list independent schedules, their locations and observed runs; manage registry records through the CLI/API, or set up and troubleshoot rostr. Use when the user asks about agents or schedules tracked by rostr."
---

# rostr

rostr is a registry, reconciler and address book for long-running coding agents (Claude Code, Codex, Pi, omp)
in herdr panes and T3 Code threads. The server holds the desired state: which agents should exist, in which
space, on which computer (node), in which folder, with which launch profile, and who each reports to. A client
per herdr session (`rostr-node`, started by rostr's herdr plugin) makes herdr match: it launches what is missing,
brings agents back after crashes and herdr restarts with their own session, name and workspace label, keeps
its bindings (agent → pane), and reports status and addresses. A client per T3 Code environment only reads:
each open thread there is an agent. rostr also stores an inventory of schedules (cron, systemd and the like);
it never discovers or runs them.

rostr never sends prompts or carries messages, sends no alerts, and never starts, stops or restarts herdr or
T3 Code.

The full command list is `rostr --help`. In a rostr checkout, see the [API reference](../../docs/api.md)
and [OpenAPI contract](../../openapi.yaml) for fields and event types.

## Connect

- CLI: `rostr` on `PATH`. It reads `ROSTR_URL` and `ROSTR_TOKEN` from the environment; when `ROSTR_URL` is
  unset, from `${XDG_CONFIG_HOME:-~/.config}/rostr/cli.env` (environment wins per key). Behind
  `tailscale serve` no token is needed: the Tailscale login identifies you.
- Do not print the token or put it in a command line; let the CLI read it.
- `rostr me` shows your grants. Roles add up: `viewer` reads, `member` adds `contact`, `operator` adds
  changes, `owner` adds grants. `rostr get <path>` reads any JSON endpoint; `--json` prints the raw answer.
- An agent `<ref>` is its id or unique name. A name used in two spaces answers `409 ambiguous`; use the id.
  Names resolve only live agents, so a retired agent needs its id.

## Hosts

A node serves one host, the system its agents run in; `rostr get /v1/nodes` shows it as `host` (`type`, and
what rostr can do there: `can`, `describes`, `durable`, `reads`). An agent's place there is its instance: a
herdr pane, a T3 Code thread. Most of this skill describes herdr. In **T3 Code** (`host.type` `t3code`):

- rostr only reads. An unsettled thread is an agent; its name, kind, profile, folder and workspace label are
  the thread's title, provider, worktree and project, and follow the thread. `agent edit` of those answers
  `409`: change them in T3. Space, tags, notes, artifacts, reports-to and expiry are still rostr's.
- `agent add` on such a node answers `409 host_cannot_launch`; threads are started in T3 and registered by
  the node, or adopted (`rostr adopt --node <id> --instance <thread id> --space <space>`).
- Settling, archiving or deleting the thread in T3 retires the agent; reopening a settled or archived thread
  brings the same agent back. `agent retire` leaves the thread alone. An expiry retires and closes nothing.
- `host.reads` is `model` only: no usage and no effort are ever reported, so none shown is not zero.
- When T3 Code is down the node reports nothing (`stale`, then `offline`); nothing is retired meanwhile.

## Statuses

`idle` ready for input; `working`; `blocked` a question or permission prompt is waiting for a person, or (omp)
a provider error stopped the turn, or (T3 Code) the run failed; `done`
finished in the background, not yet looked at (T3 Code: its last run completed and its owner has not snoozed
the thread); `asleep` the omp session is
saved and the pane can wake it;
`exited` the program ended, pane still open; `unknown` the host cannot tell; `missing` should run, no pane yet;
`disabled`; `retired`; `node_offline`. Node state: `stale` after 90 s of silence, `offline` after 10 min; a
node with `may_sleep = true` (a laptop) is neither while away.

Model and effort (`inference` in `agent show --json`) are the last values the main session reported, not a
promise about the next turn. A missing value is unknown, not off; only an explicit `off` means off.

Events, newest first: `rostr get '/v1/events?agent=X&order=desc&limit=50'`. Conflicts and untracked agents
on a computer: `rostr get /v1/nodes/<node id>`. In `rostr usage`, a trailing `+` on `COST` means some usage
had no known price.

## Contacting an agent

Message another agent only when the task calls for it. First check `rostr agent show X`: do not interrupt a
`working` agent unless the user said to. A `blocked` agent is usually waiting for a person: read its pane
first. If it is a question, tell the user instead of typing into it (`herdr agent prompt` refuses it with
`agent_blocked`; do not push raw keys unless asked). If it is a provider error, it is not waiting for anyone.
`missing`, `exited`, `node_offline`, `disabled` and `retired` have nothing running to reach.

`rostr contact X` (needs `member`) prints each channel with ready-made commands. Prefer the agent's Buzz
channel when it is `attached` (see herdr-buzz's
[buzz-messaging skill](https://github.com/frankjoshua/herdr-buzz/tree/main/skills/buzz-messaging)). Otherwise run the printed `herdr-pane`
command, replacing `<text>` and nothing else. When the computer has an ssh target the whole remote command is
one quoted `ssh` argument, so the text must not contain a single quote; reword it. On that computer you may run
the inner `herdr agent prompt <name> '<text>'` directly (a single quote is then written `'\''`). Do not guess
pane ids or herdr names, and do not type into panes you were not asked to touch.

An `asleep` agent may be waiting for its sleep screen, especially after a restart. Use `send_text` and `submit`
only after verifying the sleep screen is still in the foreground of that pane; never type raw input into a
shell. When you can't verify it, use `rostr agent wake`, wait for omp, then use normal `herdr agent prompt`.
Typing directly into a visible sleep screen and pressing Enter also works while the server is unreachable.

An agent in T3 Code has a `t3-thread` channel: `prompt` is `t3 thread send <thread> '<text>'` (a busy thread
takes it as its next turn, nothing is interrupted) and `read` is `t3 thread show <thread>`, both run on the
environment's computer as printed (they may carry `--base-dir`); its `web` link opens the thread in T3.

`contact` errors: `404` unknown or not visible, exit 2 missing `member`, `409 no_channel` nothing usable now.

## Changing records

Change records when the task needs it. Your own temporary agents are yours to register, edit and expire
(see `--expires` below). Adding, retiring, disabling or moving a long-running agent is creating or closing an
agent, which an owner decides. Agent changes need `operator` on the space or agent and reach the computer
within seconds. Side effects:

- `agent add` launches it in a new herdr workspace; `adopt --instance <pane id>` registers an agent already running there
  (`untracked` on the node) without restarting it. The profile must exist in that computer's
  `~/.config/rostr/node.toml` and the space be in its `accepted_spaces` (see `rostr get /v1/nodes`).
- Names and workspace labels belong to rostr: renaming an agent or workspace in herdr is reverted on the next
  pass. Rename with `rostr agent edit --name` / `--label`. Retired agents cannot be edited (`409`).
- `--tag` and `--artifacts` replace the whole list. A tag grant covers every agent carrying that tag, so
  adding a tag can widen access. Artifact pointers publish nothing; do not collect artifacts unless asked.
  `--reports-to` only describes the org chart and grants nothing.
- `--disable` stops future launches and leaves a running agent alone. `--no-relaunch`: when its program ends
  it is retired instead of relaunched. `retire`: rostr forgets it (history kept) and leaves its pane alone.
- `--expires <ISO>|none` (add, edit, adopt): at expiry the client closes the verified pane, even if working,
  and retires the agent; setting it is explicit permission to stop the agent. It uses the client's clock and
  cached date, so extend or clear it before expiry; downtime delays cleanup, and conflicted or unverifiable
  panes are not closed. When you launch and register another agent for a job, set its expiry to the expected
  finish plus a margin, and extend it if the job runs long.
  Do not add one to agents an owner started or to long-running agents, and do not infer a date from a parent,
  status, tags or who authenticated the request.
- `rostr sleep-after` reads the server-wide policy. `rostr sleep-after 24h` sets it; `off` stops new sleeps
  including per-space and per-agent overrides. Changing the global setting needs the bootstrap server owner with manage
  scope or operator access on every space. Agent-only or node-only grants do not qualify.
- `rostr sleep-after --space <slug> [<duration>|never|default]` reads or sets a space-level override (needs
  operator access on that space). Precedence: global `off` > agent override > space override > global default.
- Only idle or done omp agents in verified, unfocused panes with a resumable session auto-sleep. A configured
  Buzz channel or a running background job prevents sleep. `agent edit --sleep-after <duration>` overrides
  the default, `never` opts out, `default` inherits. Policy changes do not wake sleepers.
  `rostr agents --status asleep` lists them; `rostr agent wake <ref>` wakes one without a message and needs
  operator access on that agent. Wake before changing its kind, node or folder, disabling resume, or adding
  a Buzz channel. Expiry still retires the sleeper; wake does not enable a disabled agent.

What herdr actions do to records:

- Closing an agent's pane or workspace by hand retires it; do not close panes to restart an agent.
- Agents the client registered by itself (started by hand in herdr) are retired when they quit. Added or
  adopted agents that quit in an open pane are relaunched there after a 20 s hold, so a person can restart
  them by hand first.
- Nothing that happens while the client is down counts as a decision; restarts restore sleep screens for
  asleep agents and otherwise bring back agents that should run.

## Schedules

`rostr schedules` and `rostr schedule show <id>` read the inventory; writes need `operator` on the space.
Writes change rostr's record only: they never create, disable or delete the real cron job or unit, and
`schedule rm` leaves the job running. `enabled` is configuration, not proof that it runs; stale values are
last-known. On edit, a supplied `agent_ids` list replaces all targets, including ones hidden from you, so do
not echo a filtered view back. Store safe summaries, never raw commands, environment values or credentials.

## Guards

- Do not print or paste tokens. Grants and tokens are for owners; see `references/setup.md`.
- Conflicts (one agent in two panes) and untracked agents are reported, not resolved: tell the user; do not
  close panes or retire agents to fix them.
- Restarting herdr does not fix rostr and interrupts every agent's running turn, so restart only the client
  (`rostr-node`), which is safe; see `references/troubleshoot.md`. Test in a named herdr test session, not
  one people work in.

## References

- `references/setup.md`: adding rostr to a computer, an extra herdr session or a T3 Code environment, CLI
  config, grants and roles, Tailscale sign-in.
- `references/troubleshoot.md`: client files per session, forcing a pass, restarting the client, `/health`
  reasons, `launch_failed`, expiration cleanup, Buzz bridges, a T3 Code node.
