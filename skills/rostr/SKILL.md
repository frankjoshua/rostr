---
name: rostr
description: "Use rostr, the registry, reconciler and address book for coding agents in herdr panes: find which agents exist and where they run, look up how to reach one, register, adopt, edit or retire agents, set who an agent reports to, read token usage, add rostr to a computer's herdr, or troubleshoot rostr-node. Use when the user mentions rostr, asks which agents are running or how to reach one, or asks to set up rostr on a computer."
---

# rostr

rostr keeps the list of agents that should exist (kind, folder, computer, launch profile, space), and a client
on each computer (`rostr-node`, started by the rostr herdr plugin) makes herdr match: it launches what is
missing, relaunches after crashes and herdr restarts with the agent's own session, and keeps every agent's
current address. Everything goes through the REST API; the `rostr` CLI is a thin client of it.

rostr never sends prompts or carries messages, and never starts, stops or restarts herdr. To talk to an agent,
look up its address with rostr, then use that channel yourself.

## Before you start

- The CLI is `bin/rostr` in the rostr checkout (often linked onto `PATH` as `rostr`). It needs `ROSTR_URL`
  and, for anything but public endpoints, `ROSTR_TOKEN` (a person or service token). If they are not set, ask
  where the env file is; never print a token.
- `rostr --help` lists every command. Exit codes: 0 ok, 1 not found / conflict / error, 2 forbidden, 64 usage.
- Add `--json` when you need to parse output.

## Find and reach agents

```bash
rostr agents                                  # every agent you can see: space, computer, kind, status, reports to
rostr agents --space work --status working    # filters: --space --node --tag --status --name
rostr agent show reviewer                     # one agent in full
rostr contact reviewer                        # how to reach it: its pane and channels, with ready-made commands
rostr contact reviewer --type herdr-pane --json
```

`contact` answers 404 (unknown), 403 (no contact rights) or 409 (it has no usable channel right now, with its
status). For a herdr pane it returns runnable commands (`herdr agent prompt <name> …`), prefixed with `ssh`
when the agent is on another computer. Use those; don't guess pane ids or names. An agent's `links` (from its
computer's `[links]` in `node.toml`, e.g. `web` → a web terminal on its pane) are URLs to open it elsewhere; viewers see them too.
Its `tokens` (`[{source, name, text}]`, from its herdr workspace's and pane's `report-metadata`, sources `herdr-workspace` and `herdr-pane`) are display-only badges; they grant nothing.

Statuses: `idle`, `working`, `blocked`, `done`, `exited`, `unknown` (herdr can't tell), `missing` (should run,
no pane), `disabled`, `retired`, `node_offline`.

## Change agents (needs `operator` on the space or agent)

```bash
rostr agent add --space work --name reviewer --kind claude --node <node id> --profile claude --cwd ~/src/app
rostr adopt --node <node id> --pane w3:p1 --space work --name reviewer --profile claude   # an agent already running
rostr agent edit reviewer --reports-to lead      # who it reports to: an agent, or a person's principal id; none clears
rostr agent edit reviewer --tag review --tag app # tags replace the whole list
rostr agent edit reviewer --disable              # keep it registered, stop launching it
rostr agent retire reviewer                      # rostr forgets it and leaves its pane alone
rostr channel add reviewer --type buzz --config '{"identity":"reviewer"}'
```

- Profiles are names defined in the computer's `~/.config/rostr/node.toml` (`node.<session>.toml` for the node
  of a named herdr session); rostr never sees their commands.
- "Reports to" only describes; it grants nothing. Loops, the agent itself and retired agents are refused.
- Changes reach the computer at once over its WebSocket; the agent launches within seconds if it should run.

## Give access (needs `owner` on the space)

A principal (person, service) can do nothing until a grant gives it a role on a space, one agent (by id), a
tag (`space:tag`) or a node: `viewer` sees, `member` also gets contact details, `operator` also changes
agents, `owner` also grants.

```bash
rostr principal add --type service --name dashboard --scope viewer   # prints "<principal id> <token>" once
rostr grant add --principal <principal id> --role viewer --space work [--expires 2027-01-01T00:00:00Z]
curl -s -H "authorization: Bearer $ROSTR_TOKEN" "$ROSTR_URL/v1/grants?object=space:work"   # who has access
rostr grant rm <grant id>                                             # takes effect at once
rostr principal tailscale <principal id> alice@example.net            # server owner only: that Tailscale login signs in as this person (none unlinks)
```

Never print a token; hand it over through a file only its user can read. Give the lowest role that
works, and an expiry for temporary access. The README's "Access and grants" and "Security model"
sections have the full rules.

## Usage and events

```bash
rostr usage --since 24h --by agent,role          # tokens and cost; roles: main, advisor, subagent, helper
rostr usage --since 7d --agent reviewer --by model
curl -s -H "authorization: Bearer $ROSTR_TOKEN" "$ROSTR_URL/v1/events?agent=reviewer"   # what happened to it
curl -s "$ROSTR_URL/health"                      # ok | degraded | critical, with the reasons
```

## Rules that matter

- **Never restart herdr** to fix rostr, and never test on herdr sessions people are working in.
- Conflicts (one agent in two panes) are reported, never resolved for you: tell the user, don't kill panes.
- With `[register]` in node.toml, every coding agent the client sees running in herdr that rostr does not know
  yet is registered automatically (name: its herdr name, else its workspace label, else its folder; `name-2`,
  … when taken) into `space`, reporting to no one — or, in a herdr worktree whose label names another agent
  (e.g. `LEAD-12`), or with `repo = true` in a worktree of the repo another agent works in, into that agent's
  space, reporting to it. Nothing is registered into a space until an operator has added one agent of it to
  that computer. Without `[register]`, untracked agents are only shown. Registered agents have
  `relaunch_on_exit` false: herdr restarts bring them back, but quitting one (or its pane dying) retires it.
  Starting the program again in that pane registers a new agent.
- The client changes what should be only from deliberate actions it saw in herdr while it ran: a Buzz bridge
  attached or detached by hand, a worktree removed, an agent's pane or workspace closed by hand (`herdr pane
  close`, `herdr workspace close`, closing it in herdr's UI) — that agent is retired, not relaunched — and the
  program of an agent with `relaunch_on_exit` false ending (retired, `agent_retired` reason `exited`). Crashes,
  other agents exiting, herdr stops, kills and restarts, and anything that happened while the client was not
  running never change it: those agents come back. To stop an agent for good, close its pane, `--disable` it
  or `retire` it through rostr.
- An agent with `relaunch_on_exit` true (the default for agents added or adopted through rostr) that quits in a
  pane left open is relaunched there after 20 s, so a restart by hand wins. `rostr agent edit <ref> --relaunch`
  makes a registered agent come back like that; `--no-relaunch` makes any agent retire when it quits.

## Add rostr to a computer's herdr

You need: herdr ≥ 0.8.2 and Node.js 22 on the computer, the server's URL, and a person token with `owner`
(to create the node). Do each step; check before moving on.

```bash
# 1. The client code
git clone <rostr repo> ~/rostr && cd ~/rostr && npm ci

# 2. Register the computer and write its config (the node token is printed once)
curl -s -X POST -H "authorization: Bearer $ROSTR_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"workstation","ssh_target":"alice@workstation"}' "$ROSTR_URL/v1/nodes"
bin/rostr-node enroll "$ROSTR_URL" <node id> <node token>   # writes ~/.config/rostr/node.toml + node.token
```

3. Edit `~/.config/rostr/node.toml`: `accepted_spaces` (spaces this computer runs agents for), one
   `[profiles.<name>]` per way of launching an agent (`argv`, optional `env`), and optionally `[register]`
   (`space`, `profiles` per kind, optional `label`, `repo`) to register agents started by hand. See the
   README's Configuration section for every key.
4. In `~/.config/herdr/config.toml`, set `[session] resume_agents_on_restore = false`, so herdr does not
   restart agents itself with a bare `claude --resume` (rostr restarts them with their profiles).
5. Install herdr's integration for each agent kind you run (`herdr integration install claude`, `omp`,
   `codex`, `pi`), so herdr reports each agent's session and rostr can resume it.
6. Link the plugin and start the client without restarting herdr:

```bash
herdr plugin link ~/rostr/herdr-plugin
herdr plugin action invoke reconcile --plugin rostr    # starts rostr-node now; herdr's startup hook does it later
```

7. Check: `tail ~/.local/state/herdr/plugins/rostr/loop.log` shows `connected` and passes;
   `curl -s -H "authorization: Bearer $ROSTR_TOKEN" $ROSTR_URL/v1/nodes` shows the computer connected;
   `rostr agents` lists what it runs. Then add or adopt agents.

Another herdr session on the same computer (`herdr --session work2`) gets its own node: register a second
computer entry, `bin/rostr-node enroll "$ROSTR_URL" <node id> <node token> --session work2` (writes
`node.work2.toml` + `node.work2.token`), edit `~/.config/rostr/node.work2.toml`, then
`herdr --session work2 plugin action invoke reconcile --plugin rostr`. Sessions without such a file are left alone.

## Troubleshoot

- Client log and state: `~/.local/state/herdr/plugins/rostr/` (`loop.log`, `loop.pid`, `desired.json`,
  `bindings.json`, `closed-panes.json` and `exited-agents.json` for hand closes and ended programs waiting for the
  server) for the default herdr session's
  node; `…/plugins/rostr/sessions/<session>/` for the node of a named session. One loop per herdr session that
  has a node.
- Force a pass: `herdr plugin action invoke reconcile --plugin rostr` (add `--session <session>` before
  `plugin` for a named session; also starts that session's loop if it is down, and touches no other session).
- After updating the client code, restart only the loops: `kill $(jq -r .pid
  ~/.local/state/herdr/plugins/rostr/loop.pid)` (and each `sessions/<session>/loop.pid`), then the reconcile
  action above in each session. Never restart herdr.
- `/health` `degraded`: read `issues` — `missing` (should run, no pane: see `launch_failed` events),
  `conflict`, `stale` node, `launch_refused` (space not in `accepted_spaces`), a channel not attached. A node
  with `may_sleep = true` in its `node.toml` (a laptop) is not `stale`/`offline`, nor its agents missing, while it is not online.
- `launch_failed` repeats with backoff up to 10 min; fix the profile or folder, then force a pass.
