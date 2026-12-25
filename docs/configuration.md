# Configuration

**Server** (environment): `ROSTR_DB` (SQLite file), `PORT` (8787), `HOST` (bind address of the main port,
`0.0.0.0`), `ROSTR_SPACES` (`slug:Name,…`, read by `init`, which requires at least one space),
`ROSTR_CORS_ORIGINS`, `ROSTR_TAILSCALE_PORT` (unset: off; a port for the Tailscale listener, where
`Tailscale-User-Login` identifies callers; reachable only by `tailscale serve` on the host, see
[Sign in with Tailscale](../README.md#sign-in-with-tailscale-optional)), `ROSTR_TAILSCALE_HOST` (bind address of that
listener, `127.0.0.1`; the container image sets `0.0.0.0` and the compose file publishes the port on the host's
loopback only), `ROSTR_HEALTH_DETAIL` (`0` hides agent names and attach errors in `/health`),
`ROSTR_EVENT_RETENTION_DAYS` (90) and `ROSTR_USAGE_RETENTION_DAYS` (400), both numbers above 0 (the server
refuses to start otherwise). Node reports larger than 8 MiB are refused (the node sends usage in bounded
batches).

With the compose file (`deploy/docker-compose.yml`), set these in the environment of `docker compose`:
`ROSTR_PORT` (host port of the main port, 8787), `ROSTR_BIND` (host address it is published on, default
`0.0.0.0`; set `127.0.0.1` when a proxy on the same host fronts it), and `ROSTR_SPACES`, `ROSTR_CORS_ORIGINS`, `ROSTR_TAILSCALE_PORT`,
`ROSTR_HEALTH_DETAIL`, `ROSTR_EVENT_RETENTION_DAYS` and `ROSTR_USAGE_RETENTION_DAYS`, which pass through to
the server.

**Node** (`~/.config/rostr/node.toml`, or `node.<session>.toml` for a named herdr session, or the file
`--config` names, written by `rostr-node enroll`; launch profiles and channel settings never leave the computer):

```toml
server = "https://rostr.example.net"
node_id = "…"
token_file = "~/.config/rostr/node.token"   # optional: the default is beside this file, node.toml → node.token
ssh_target = "alice@workstation"     # optional: contact commands for other computers start with ssh
accepted_spaces = ["personal", "work"]
may_sleep = false                    # optional: true for a computer that sleeps (a laptop), see Monitoring

[host]                               # the system this node serves
type = "herdr"
session = "default"                  # optional: the herdr session (node.work2.toml: "work2")
label = '^([A-Za-z][A-Za-z_]*)-[0-9]+$'   # optional: a worktree label whose group 1 names the agent it reports to
repo = true                          # optional: a worktree of a registered agent's repo reports to that agent

[profiles.claude]
argv = ["claude"]
[profiles.claude-work]
argv = ["claude"]
env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }

[channels.buzz]                      # only for agents with Buzz channels
bridge = "~/herdr-buzz/bin/bridge"

[usage.prices."claude-sonnet-5-5"]   # optional: USD per million tokens, for usage files without a cost
input = 3.0
output = 15.0
cache_read = 0.3                     # cache prices may be left out (counted as free)
cache_write = 3.75

[[limits]]                           # optional: report the usage limits of the accounts signed in here, one table
read = "codex"                       # per tool and login: codex, claude, antigravity, cursor or omp
[[limits]]
read = "claude"
env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }  # optional: which login (codex: CODEX_HOME)
[[limits]]
read = "omp"
argv = ["omp", "--profile", "work"]  # optional: the command, when not the tool's own name

[register]                           # optional: register every agent this node sees in herdr
space = "personal"                   # space for an agent with no manager (one of accepted_spaces)
profiles = { omp = "omp", claude = "claude" }  # profile a registered agent is relaunched with, per kind
[register.paths]                     # optional: another space for agents in a folder (the longest match wins)
"/home/alice/work" = "work"

[links]                              # optional: links shown on each agent, filled for its pane
web = "https://workstation.example.net:7317/?pane={pane_id}"
```

A T3 Code node (see [Hosts](overview.md#hosts)) has no profiles and no channel settings:

```toml
server = "https://rostr.example.net"
node_id = "…"
accepted_spaces = ["work"]

[host]
type = "t3code"
url = "http://localhost:3773"        # the environment's own address (with or without its /mcp)
subagents = false                    # optional: true makes the threads of its agents' subagents agents too
# home = "~/.t3-work"                # optional: its data directory (T3CODE_HOME) when not T3's default;
#                                    # `rostr contact` then prints `t3 thread … --base-dir` commands for it

[register]                           # every thread this node sees becomes an agent
space = "work"                       # where: one of accepted_spaces, on which this node holds operator
[register.paths]                     # optional: another space for threads in a folder (the longest match wins)
"/home/alice/personal" = "personal"

[links]                              # optional; each thread already carries T3's own link as `web`
board = "https://board.example.net/?thread={thread_id}"   # {environment_id}, {thread_id}, {project_id}
```

Its sign-in is beside it under its name (`node.t3.toml` → `node.t3.host.json`, written by `rostr-node login`),
and its state in `~/.local/state/rostr/<node id>/`.

Token usage: every 10 s pass the node reads the new lines of each bound agent's own session files
(omp: `~/.omp/agent/sessions`, with advisors and subagents; Claude Code: `projects/` in the profile's
`CLAUDE_CONFIG_DIR` or `~/.claude`; Codex: `sessions/` in `CODEX_HOME` or `~/.codex`) and reports only
numbers: tokens and cost per session, role, model and hour. omp records its own cost; Claude Code and
Codex are priced from `[usage.prices]`, and a model without a price has an unknown cost. Read
positions live in `usage.json` in the node's state directory (written compactly only when its state changes); deleting
it rereads the files to the same totals. A session file is counted for one agent on the node: the agent whose
session it is, or, when no agent reports it, the first agent that finds it the newest in its folder; an agent
with no session reported gets no usage while the newest file in its folder is another agent's. A count above
2^40 in a log line is ignored.

Usage limits: for each `[[limits]]` the node asks that tool at start and every 5 minutes, on any host, and reports what
it says of the account: the plan, how much of each limit is used and when it resets (`GET /v1/limits`).

| `read` | How it is asked |
|---|---|
| `codex` | its app server (`codex app-server`), `account/rateLimits/read` |
| `claude` | Claude Code's SDK control request `get_usage`, which Anthropic marks as experimental; no model runs |
| `antigravity` | `agy usage --json` |
| `cursor` | the request Cursor's own `/usage` screen makes, with the login its CLI keeps (or `CURSOR_AUTH_TOKEN`): the CLI prints no usage. Undocumented by Cursor; the login is only read |
| `omp` | `omp usage --json`: every account signed in there, of any provider |

`argv` replaces the command a tool is started with (found on the loop's own `PATH`; a leading `~/` is your home
directory), `env` adds to its environment. An account several tools or nodes report is listed once, with the figures of the
first in the file that has any; saved resets come from whichever tells them. Each tool gets 60 s and is asked on its
own: one that fails is logged once and keeps its last figures, or shows as `unavailable` when it never answered, and the
others go on. The full email, account and organisation ids and logins stay on this computer: a report carries a masked
email (`j…@example.com`) and a hash. Without `[[limits]]` nothing is asked or reported; taking them all out leaves the last
figures on the server.

Before downgrading a client to a release with the older usage cursor format, stop its loop and remove that
session's `usage.json`; the older reader must rebuild its own cursors rather than mix the two formats.

Reports carrying pending usage, sessions or results are confirmed only after the server commits them.
A connection lost before that acknowledgement resends the report; absolute usage totals and result sequence
numbers keep those retries from counting twice.

Links: `[links]` holds up to 8 `name = "template"` entries (names match `^[a-z][a-z0-9_-]{0,31}$`, templates start
`https://` or `http://`). For every pane with an agent the node fills `{pane_id}`, `{herdr_name}` (empty when the
agent exited), `{session}` (the herdr session) and `{workspace_id}`, each URL-encoded, and reports the links with the
pane; the agent's view shows those of its bound pane. Each `node.<session>.toml` has its own `[links]`. The node reads
it at start, so restart the loop after editing it. The placeholders are the host's own: a T3 Code node fills
`{environment_id}`, `{thread_id}` and `{project_id}`, and a template naming another host's is refused at start.

Registering: with `[register]`, every coding agent the node sees running in herdr (`omp`, `claude`, … started
by hand in any pane) that no agent of this node is bound to is registered as an agent on this computer and
bound to its pane, with `relaunch_on_exit` false: it is relaunched after herdr restarts like any other, and retired
when you quit it (see Program exits below). Its name
is the pane's herdr agent name, else its workspace label, else its folder's name; the server takes the first
free `name`, `name-2`, `name-3`, … in the space, so two agents in one folder (with or without sessions) become
`name` and `name-2`. It goes into `space` (or the space `[register.paths]` names for its folder), reporting to no
one, except in a herdr linked worktree (`herdr worktree create`) whose workspace label matches `[host] label`:
there it reports to the agent named by the pattern's first group (matched case-insensitively among this node's
agents; none or several → no manager) and joins that agent's space; with `[host] repo = true`, a worktree no
`label` match resolves reports to the one agent of this node whose folder is the repo's main checkout. A kind without a `profiles` entry is skipped. The server
registers only into a space this computer accepts where an operator of the space agreed to it: the computer
already runs an agent an operator placed there, or the node itself holds `operator` on the space (`rostr grant
add --principal <node id> --role operator --space <space>`). Without either it registers nothing. An agent already running in
a worktree gets its manager link only while it reports to no one; the node never overwrites or clears a link. An
agent you retire (or move to another computer) while it runs keeps its pane and is not registered again while it
runs there (`released.json` in the state directory); a new agent started in that pane later is. Likewise an
agent retired because its program ended leaves a plain shell, which is not registered; start the program there
again and it is registered as a new agent.

On a T3 Code node `[register]` is how threads become agents at all, and it reads differently where the host
describes its agents: the profile is the thread's provider (`profiles` is not used), the name is the thread's
title as it is (not made unique), and a thread reopened after its owner settled or archived it brings its agent
back instead of registering a new one.

Hand closes: closing an agent's pane or workspace by hand while herdr runs (`herdr pane close`, `herdr workspace
close`, the close key in herdr's UI) retires that agent and it is not relaunched. The client calls it a hand close
when a pane it saw bound to the agent during this run is gone from two looks 3 s apart while herdr answers,
and herdr announced no exit for it; the agent stays out of reconcile from the first look and its pending retire
lives in `ended.json` in the state directory until the server confirms it.

Program exits: an agent with `relaunch_on_exit` false (every agent the node registered) that this run of the
client saw running in its pane is retired when its program ends: the pane shows no agent any more (you quit it)
or is gone with `pane.exited` announced (its shell died), still so at a second look 3 s later while herdr answers.
It gets no 20 s hold and is never relaunched; its pending retire lives in `ended.json` until the server
confirms it (dropped if someone turns `relaunch_on_exit` back on first). Everything else brings the agent back:
the exit of an agent with `relaunch_on_exit` true (the pane stays, or herdr announces `pane.exited`), a herdr stop,
kill or restart (herdr refuses requests while stopping, and its event socket closing ends the client), and any pane
that ended or disappeared while the client was not running. When herdr reports a worktree removed (`herdr worktree
remove`), the node has its agents retired and never relaunches them (the removed paths live in
`removed-paths.json` until no agent is in them, at most 7 days).
