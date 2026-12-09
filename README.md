# rostr

A registry, reconciler and address book for long-running coding agents (Claude Code, Codex, Pi, omp)
that live in [herdr](https://github.com/herdrdev/herdr) panes or [T3 Code](https://github.com/pingdotgg/t3code)
threads on one or more computers.

You tell rostr which agents should exist — in which folder, on which computer, launched how — or let it pick up
the agents you start in herdr yourself. A small client on each computer makes herdr match: it launches what is
missing, puts agents back after a herdr restart or a crash with their own session, name and label, and never
starts a duplicate. In T3 Code rostr only reads: every thread you have open there is an agent, for as long as
you keep it open. rostr also keeps the current way to reach every agent (its pane or thread, its Buzz channel,
ready-made commands), so scripts look addresses up instead of guessing them.

rostr never sends prompts or carries messages, and never starts or stops herdr or T3 Code itself.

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
  its host lets rostr do. See [Hosts](#hosts).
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
  optional Tailscale listener behind `tailscale serve`. See [Access and grants](#access-and-grants) and
  [Security model](#security-model); terms are in the [Glossary](#glossary).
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
| agents come from | the API, adoption, `[register]` | adoption, `[register]` |
| an agent ends when | you retire it, close its pane by hand, its program ends (`relaunch_on_exit` false) or its date passes | you retire it, or settle, archive or delete its thread; its date passes |
| channels | `herdr-pane`, `buzz` | `t3-thread` |

`reads` is what rostr learns of an agent's work there: its token `usage`, its `model`, its `effort`. What a
host does not list is never reported from it, so for an agent in T3 Code no usage does not mean it spent
nothing.

**herdr** is the host the rest of this page describes unless it says otherwise.

**T3 Code.** The node reads the environment as an outside program, signed in for read-only access
([step 3](#3-add-a-t3-code-environment-optional)), at least every 5 s. Every unsettled thread T3 lists is an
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
  are `pr`, `branch`, `mode` and `snoozed`.
- The threads of an agent's subagents and the agent steps of workflow runs, which T3 keeps out of its own
  thread lists, are no agents. With `[host] subagents = true` a subagent's thread is one, reporting to the
  agent of its parent thread.
- Settle, archive or delete a thread and its agent is retired (`agent_retired`, cause `owner`, reason
  `settled`, `archived` or `deleted`). Open a settled or archived thread again and it is the same agent again,
  with its id, history and everything rostr kept of it (`agent_restored`). An agent you retire in rostr leaves
  its thread alone, and that thread is not registered again while it stays open.
- rostr starts nothing there: `POST /v1/agents` on such a node, and moving an agent to it, answer 409
  `host_cannot_launch`. Agents come from `[register]` or `rostr adopt`. An expiration date retires the agent
  and leaves its thread. There is no relaunch, sleep, session resume or usage metering.
- While T3 Code does not answer, the node reports nothing and decides nothing: it shows `stale` after 90 s and
  `offline` after 10 min, and its agents come back as they were when T3 does.

## Set up

Use Node.js 22.13 or newer (or Docker) for the server, and herdr ≥ 0.8.2 or T3 Code ≥ 0.1.13 plus Node.js 22.13
or newer on each computer that runs agents. The server can run anywhere the computers can reach; one computer can do both.
Nodes that put omp agents to sleep require Node.js 22.15 or newer.

### 1. Run the server (once)

```bash
git clone https://github.com/frankjoshua/rostr.git rostr && cd rostr
ROSTR_SPACES="personal:Personal,work:Work" docker compose -f deploy/docker-compose.yml up -d --build
docker exec rostr node server/index.js init --owner alice     # prints the owner token once: keep it
```

Without Docker: `npm ci`, then `ROSTR_DB=rostr.db ROSTR_SPACES="personal:Personal,work:Work" node server/index.js init --owner alice`
(`init` refuses to run without at least one space) and `ROSTR_DB=rostr.db node server/index.js`. If computers
connect from elsewhere, put it behind a TLS proxy with WebSocket support and a read timeout above 25 s, the
interval of the event stream's keepalive; 120 s is a good value. The compose file publishes the main port on
every address of the host: set `ROSTR_BIND=127.0.0.1` when a proxy on the same host fronts it. Check:
`curl -s https://rostr.example.net/health`.

#### Sign in with Tailscale (optional)

People can use the status page and the API with their Tailscale identity instead of a token, through
[`tailscale serve`](https://tailscale.com/docs/features/tailscale-serve) on the server's host. Node tokens
use the main listener only.

1. Set `ROSTR_TAILSCALE_PORT` (e.g. `8788`) for the server. It then opens a second listener on that port,
   where the `Tailscale-User-Login` header identifies the caller; the main port ignores the header. Nothing
   but `tailscale serve` on the same host may reach that listener, so it binds `ROSTR_TAILSCALE_HOST`, by
   default `127.0.0.1`: without Docker there is nothing more to set. With Docker the image sets
   `ROSTR_TAILSCALE_HOST=0.0.0.0` inside the container and the compose file publishes the port on the host's
   `127.0.0.1` only: `ROSTR_TAILSCALE_PORT=8788 docker compose -f deploy/docker-compose.yml up -d`.
2. On the same host (on the tailnet): `tailscale serve --bg 8788`, which serves
   `https://<host>.<tailnet>.ts.net/` from `http://127.0.0.1:8788` (`--https=8443` puts it on another port if
   443 is taken; `tailscale serve status` shows it). Never use `tailscale funnel` for it.
3. Link each person's Tailscale login, as the server owner (see [Access and grants](#access-and-grants)):
   `rostr principal tailscale <principal id> bob@example.net`.

Check: `curl -s https://<host>.<tailnet>.ts.net/v1/me` from a tailnet device shows you, with `tailscale_login`.

### 2. Add rostr to each computer's herdr

Run these on the computer. `rostr node add` uses the CLI's `ROSTR_URL` and `ROSTR_TOKEN` (unscoped or
`owner`), or your linked Tailscale sign-in. Set `ROSTR_NODE_URL` to the main rostr server URL reachable by
the node (the same as `ROSTR_URL` if the CLI uses the main listener), not the Tailscale sign-in listener.
Nothing here restarts herdr or touches its agents.

1. **Get the client.**
   ```bash
   git clone https://github.com/frankjoshua/rostr.git ~/rostr && cd ~/rostr && npm ci --ignore-scripts
   ln -s ~/rostr/bin/rostr ~/.local/bin/rostr      # optional: the CLI on PATH
   ```
   The client needs no compiled addons; only a server install needs the native SQLite build.
2. **Register the computer** and write its config. The node token is shown this once; it goes from one
   command to the other through a pipe, never onto a command line:
   ```bash
   bin/rostr node add --name workstation --ssh-target alice@workstation | {
     read -r id token && printf '%s\n' "$token" | bin/rostr-node enroll "$ROSTR_NODE_URL" "$id"
   }   # enroll reads the token from standard input; writes ~/.config/rostr/node.toml + node.token (0600)
   ```
3. **Say what it runs.** In `~/.config/rostr/node.toml`, set `accepted_spaces` and add one
   `[profiles.<name>]` per way you launch an agent, and `[register]` if the client should register the agents
   you start in herdr yourself (see [Configuration](#configuration)).
4. **Stop herdr restoring agents itself**, so agents come back with your profiles rather than a bare
   `claude --resume`:
   ```toml
   # ~/.config/herdr/config.toml
   [session]
   resume_agents_on_restore = false
   ```
5. **Install herdr's agent integrations** for the kinds you run, so herdr reports each agent's session and
   rostr can resume it: `herdr integration install claude` (and `omp`, `codex`, `pi`).
6. **Link the herdr plugin and start the client now.** The plugin's startup hook starts `rostr-node` with
   every herdr server; the `reconcile` action starts it right away, so herdr needn't restart:
   ```bash
   herdr plugin link ~/rostr/herdr-plugin
   herdr plugin action invoke reconcile --plugin rostr
   ```
7. **Check.** `~/.local/state/herdr/plugins/rostr/loop.log` shows `connected to …` and passes, and the
   computer's `state` is `online` in `bin/rostr get /v1/nodes`.

To remove rostr from a computer: `herdr plugin unlink rostr`, then stop the client with `kill $(jq -r .pid
~/.local/state/herdr/plugins/rostr/loop.pid)` (and each other session's `sessions/<name>/loop.pid` there). Its
agents keep running; herdr just stops being reconciled.

#### Several herdr sessions on one computer

Each herdr session (`herdr --session work2`) gets its own rostr node: its own computer entry, config, token
and state. The plugin is linked once for all sessions; its startup hook and actions start the node of the
session they run in, and do nothing in a session without a config file. To add one for session `work2`:

```bash
bin/rostr node add --name workstation-work2 --ssh-target alice@workstation | {
  read -r id token && printf '%s\n' "$token" | bin/rostr-node enroll "$ROSTR_NODE_URL" "$id" --session work2
}   # writes node.work2.toml + node.work2.token
# set accepted_spaces and [profiles.*] in ~/.config/rostr/node.work2.toml, then start it without a restart:
herdr --session work2 plugin action invoke reconcile --plugin rostr
```

Its loop keeps its files in `~/.local/state/herdr/plugins/rostr/sessions/work2/` (`loop.log`, `loop.pid`, …);
the default session's node keeps `node.toml`, `node.token` and the state directory itself. `rostr-node run
--session work2` runs that node in the foreground.

### 3. Add a T3 Code environment (optional)

A T3 Code environment (its server: `t3 serve`, or the one the desktop app runs) gets a node of its own, on
the computer it runs on. The client reads it over the environment's MCP endpoint with read-only access;
nothing here restarts T3 Code or changes a thread. Use the CLI sign-in, main server URL (`ROSTR_NODE_URL`)
and client from step 2.

1. **Register the node** and write its config (any file name; one config file per node):
   ```bash
   bin/rostr node add --name workstation-t3 --ssh-target alice@workstation | {
     read -r id token && printf '%s\n' "$token" |
       bin/rostr-node enroll "$ROSTR_NODE_URL" "$id" --host t3code --config ~/.config/rostr/node.t3.toml
   }   # writes node.t3.toml + node.t3.token (0600)
   ```
2. **Say what it serves.** In `node.t3.toml` set `[host] url` to the environment's own address (the default
   is `http://localhost:3773`; T3 Code signs outside programs in only at `https://` or `localhost` addresses),
   `accepted_spaces`, and `[register] space`: the space its threads become agents in.
3. **Let it register there.** A node is a principal; give it `operator` on that space. Until then its
   threads are listed as untracked and left alone (`rostr adopt` takes them one by one).
   ```bash
   bin/rostr grant add --principal <node id> --role operator --space work
   ```
4. **Sign the node in.** For browser approval, open the address `login` prints in a browser signed in to
   the environment (or enter a T3 pairing code there), choose **Read only**, and approve.
   ```bash
   bin/rostr-node login --config ~/.config/rostr/node.t3.toml
   ```
   If the browser is on another computer, paste the address it ends on back into the waiting command.
   For headless setup, pipe just a T3 pairing code to `login --pairing-code-stdin`. For example, on the
   environment's computer, with `jq` (if T3 uses a custom data directory, pass `--base-dir <home>` to
   `t3 auth pairing create`):
   ```bash
   t3 auth pairing create --scope orchestration:read --json | jq -er .credential |
     bin/rostr-node login --pairing-code-stdin --config ~/.config/rostr/node.t3.toml
   ```
   The sign-in is kept in `node.t3.host.json` (0600) and lasts 30 days, T3's limit: the client logs a
   reminder in its last week, and `login` again at any time replaces it under the running client. Take it
   away in T3's *Settings → Sharing & access*.
5. **Run the client** and keep it running, for example as a systemd user service:
   ```ini
   # ~/.config/systemd/user/rostr-t3.service, then: systemctl --user enable --now rostr-t3
   [Unit]
   Description=rostr node for T3 Code
   [Service]
   ExecStart=%h/rostr/bin/rostr-node run --config %h/.config/rostr/node.t3.toml
   Restart=always
   RestartSec=10
   [Install]
   WantedBy=default.target
   ```
6. **Check.** The service's log shows `rostr-node up: … host=t3code` and `connected to …`; the node is
   `online` with `host.type` `t3code` in `bin/rostr get /v1/nodes`, and `bin/rostr agents` lists your threads.

It keeps its state in `~/.local/state/rostr/<node id>/`. To remove it, stop the service; its threads are
untouched, and its agents show `node_offline` until you retire them.

### 4. Add agents

```bash
rostr agent add --space work --name reviewer --kind claude --node <node id> --profile claude --cwd ~/src/app
rostr agents
rostr contact reviewer
```

Agents already running in herdr can be adopted instead: `rostr adopt --node <id> --instance w3:p1 --space work
--name reviewer --profile claude` (the instance is the pane's id). (The herdr action *rostr: adopt this pane* does the same when
`ROSTR_TOKEN` is set in herdr's environment.) With `[register]` in the computer's `node.toml`, the client does
this by itself for every agent it sees running, once you have placed one agent of the target space on that
computer or given the node `operator` on that space. A T3 Code thread is adopted the same way, by its thread id;
its name and profile are the thread's: `rostr adopt --node <id> --instance <thread id> --space work`.

An agent's `--cwd` is an absolute path (the server refuses `~/…`; let your shell expand it) and is stored without
`.`, `..`, doubled or trailing slashes, so it compares equal to the folder herdr reports. Limits per agent: notes
16 KB, artifacts 64 KB as JSON, 64 tags, a folder of 4096 characters. A name or workspace label observed in
herdr that is longer than 64 characters is cut to 64.

### Agent skill

[`skills/rostr/`](skills/rostr/SKILL.md) teaches coding agents (omp, Claude Code, Codex) to use rostr: who they
are to rostr, which agents exist and what they are doing, how to reach one, who reports to whom, usage, events
and health, changing agents and the rules that retire or bring them back. Its `references/` cover adding rostr
to a computer, access and grants, and troubleshooting the client. It is optional; install it into your agents with:

```bash
npx skills add ~/rostr --skill rostr -g -y
```

## CLI

`bin/rostr` is a thin client of the REST API: `me`, `get`, `contact`, `agents`, `usage`, `schedules`, `sleep-after`,
`agent show|add|edit|retire|wake`, `schedule show|add|edit|rm`, `adopt`, `channel add|rm`, `space add`,
`node add`, `principal add|tailscale`, `token create|rm`, `grant add|rm`.
It takes `ROSTR_URL` and `ROSTR_TOKEN` from the environment; when `ROSTR_URL` is unset, from `KEY=VALUE` lines in
`~/.config/rostr/cli.env` (`$XDG_CONFIG_HOME/rostr/cli.env`; only those two keys, quotes stripped, the
environment wins per key), so scripts and agents need no exported secret. The file holds a token, so create it
readable by you alone: `install -m 600 /dev/null ~/.config/rostr/cli.env`, then add the two lines. The token may
be left out where the server identifies you otherwise: through `tailscale serve`, your Tailscale login does.
`rostr me` prints who you are (principal, Tailscale login) and your grants (`--json`: `GET /v1/me`).
`rostr get <path>` prints any JSON `GET` (`/health`, `/v1/nodes`, `'/v1/events?agent=reviewer'`) with those credentials.
`rostr agents` and `rostr agent show` include the last-reported raw model/provider and effort; show also includes provenance and report timestamps alongside the existing activity, tokens, links, artifacts and channels.
`rostr usage --since 7d --by agent,model` prints tokens and cost per group with a total.
`rostr agent edit dev --reports-to CTO` records who an agent reports to (an agent, or a person's principal
id; `none` clears it); `rostr agents` shows it in the REPORTS TO column, `rostr agent show` in full.
`rostr agent add|edit … --artifacts '<json array>'` stores artifact pointers with flexible metadata; `[]` clears the list.
`rostr agent add|edit … --expires <ISO timestamp>` sets an expiration date; `--expires none` clears it.
`adopt --expires …` can give an existing pane the same deadline. Lists, details and JSON show `expires_at`.
`rostr sleep-after [duration|off]` reads or sets the global policy; `rostr agent edit <ref> --sleep-after
<duration>|never|default` overrides it for one agent. `rostr agents --status asleep` finds sleepers; `rostr
agent wake <ref>` wakes one without sending a message.
`rostr schedules` lists inventory; `rostr schedule show <id>` shows one record. `schedule add|edit --config '<json object>'`
registers or updates rostr's record only, not a cron entry or timer, and `schedule rm <id>` removes only that
record. See [Schedules](#schedules).
`rostr space add <slug> --name <name>` creates a space (server owner only).
`rostr node add --name <name> [--ssh-target <target>]` enrols a computer and prints `<node id> <node token>`, once (see
[step 2](#2-add-rostr-to-each-computers-herdr)). `rostr principal add` prints `<principal id> <token id> <token>`
and `rostr token create` prints `<token id> <token>`, once; `rostr token rm <token id>` revokes a token.
Without `--json` the output is text for people: control characters in names, notes and other API strings are
shown as `\xNN`, never sent to the terminal. With `--json` every command prints the API's answer unchanged;
those whose answer has no body (`… rm`, `principal tailscale <id> none`) print
`{"removed"|"revoked"|"unlinked": "<id>"}`.
`bin/rostr --help` lists the options. Exit codes: 0 ok, 1 not found / conflict / error, 2 forbidden,
64 usage (also: no `ROSTR_URL` in the environment or `cli.env`).

## API

The full contract is [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1), also served by the server at
`GET /openapi.yaml`; `server/openapi.test.js` checks the server against it. In short:

| | |
|---|---|
| `GET /v1/me`, `GET/POST /v1/spaces` | the caller; spaces |
| `GET/POST /v1/agents`, `GET/PUT/PATCH /v1/agents/:ref`, `POST /v1/agents/:ref/retire`, `POST /v1/agents/adopt` | agents (`:ref` is an id or a unique name); `reports_to` is set on create, PUT or PATCH |
| `GET/PUT /v1/settings/sleep-after`, `POST /v1/agents/:ref/wake` | read or set the global sleep policy; wake one agent |
| `GET /v1/agents/:ref/contact[?type=]` | how to reach an agent |
| `POST /v1/agents/:ref/channels`, `PUT/DELETE /v1/agents/:ref/channels/:id` | configured channels |
| `GET/POST /v1/nodes`, `GET /v1/nodes/:id` | computers, each with its `host` (what it serves and what rostr can do there, see [Hosts](#hosts)); enrolment returns the node token once |
| `GET/POST /v1/schedules`, `GET/PATCH/DELETE /v1/schedules/:id` | independent schedule inventory; registry writes only, never native scheduler control |
| `POST /v1/principals`, `PUT/DELETE /v1/principals/:id/tailscale`, `POST/DELETE /v1/tokens`, `GET/POST/DELETE /v1/grants` | people, services, Tailscale logins, tokens, grants |
| `GET /v1/events[?since=&space=&agent=&limit=&order=desc]`, `GET /v1/stream[?since=]` | the event log (oldest first from `since`; `order=desc`: newest first); Server-Sent Events of the same, plus live `usage` frames (deltas, not stored) |
| `GET /v1/usage[?from=&to=&space=&agent=&node=&by=]` | token usage and cost summed per `by` keys (default per agent, last 24 h) |
| `GET /v1/node` | the nodes' WebSocket (node tokens only) |
| `GET /health`, `GET /metrics`, `GET /`, `GET /openapi.yaml` | health, Prometheus metrics, status page, this contract (no token) |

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

The default is `off`: it stops new sleeps everywhere, including agents with their own durations. When the global
setting is on, an agent may use its own duration, `never` to opt out, or `default` to inherit. Changes to the
policy do not automatically wake agents already asleep. In the API use `{"sleep_after":null}` for global `off`
or agent `default`. Agent create, PUT and PATCH accept the per-agent field; PATCH omission leaves it alone and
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
`operator`, `activity` or `policy_changed`) and `sleep_after_changed` (old and new global policy).

**Links.** Agent views carry `links`: name → URL, the `[links]` templates of the agent's node filled for its bound
pane (e.g. `web` → a web terminal on that pane; see [Configuration](#configuration)), `{}` when it has no bound pane.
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

Which of these a host can report at all is its `reads` (see [Hosts](#hosts)): in T3 Code the `model` is the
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

**Last active.** Agent views carry `last_active_at`: now while the agent is `working`, else the time of its latest `status_changed` to or from `working`, `null` when none is left in the event log.

**Events** (`GET /v1/events`, `GET /v1/stream`): agent changes (`agent_created`, `adopted`, `agent_changed`
(with `by: "node"` when a node made the agent follow its instance), `agent_retired`, `agent_restored`,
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
changing. `order=desc` returns the newest first instead (`next` is still the highest seq returned, or `since`
when nothing matched); `limit` is 1 to 1000 (default 500). `GET /v1/stream?since=` must be a number (400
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

## Access and grants

Everything that calls the API is a **principal**: a person, a service (a script, a dashboard), an agent
or a node. A principal can do nothing until a **grant** gives it a **role** on an **object**:

| role | adds | lets you |
|---|---|---|
| `viewer` | `see` | list agents: status, folder, profile name, session, notes, tags, reports-to, links, channel types, labels and states (not their settings); read events and usage; a space grant also reads its schedule inventory |
| `member` | `contact` | read an agent's channels and the commands to reach it |
| `operator` | `manage` | add, adopt, edit, enable/disable, retire agents; add or remove channels; a space grant also registers, edits or removes schedule records (not native scheduler configuration) |
| `owner` | `admin` | issue and revoke grants on the object; owners of a **space** also create people, services and service tokens (only the server owner links Tailscale logins) |

The object is a **space** (its agents and schedule inventory), one **agent**, a **tag** in a space (every agent in that
space carrying the tag) or a **node** (every agent placed on that computer). Agent/tag/node grants do not cover schedules. Roles add up across
grants; there are no deny rules. Grants can expire. The server's first owner (from `init`) owns every
space it creates; only that owner creates spaces (`rostr space add <slug> --name <name>`).

**Give a service read access to one space** (for example a dashboard):

```bash
rostr principal add --type service --name dashboard --scope viewer   # prints its id, its first token's id and the token, once
rostr grant add --principal <principal id> --role viewer --space work [--expires 2027-01-01T00:00:00Z]
```

Hand the token to the service out of band (an env file it alone can read). Use the same pattern for a
script that must reach agents (`--role member`) or change them (`--role operator`). Narrower objects
work the same way: `--agent reviewer` (a name or id), `--tag work:review`, `--node <node id>`.

**A person**: `rostr principal add --type person --name bob` and grant as above. To let bob sign in with his
Tailscale identity instead of a token (on the Tailscale listener, see
[Sign in with Tailscale](#sign-in-with-tailscale-optional)), the **server owner** links his login:
`rostr principal tailscale <bob's principal id> bob@example.net` (`PUT /v1/principals/:id/tailscale`;
`none` unlinks it, `DELETE`). A login identifies one person and a person has one login; linking a login
someone else has is a conflict (409), linking another replaces the old one. Only the server owner may link or
unlink a login, for anyone including themselves, and only the server owner may pass `tailscale_login` when
creating a person: a linked login acts as that person, so a space owner who could link logins could link
their own to someone with more power. `GET /v1/me` shows a principal's `tailscale_login`. To admit
everyone with a given Tailscale login domain instead of granting each person, the space's `join_rules`
must allow it (e.g. `{"tailscale": {"domain": ["example.net"]}}`, set when the space is created); then
`rostr grant add --claim tailscale:domain=example.net --role viewer --space work`. The claim counts for
linked logins only: a Tailscale login nobody linked gets 401.

**Check and revoke.** A principal sees its own grants with `GET /v1/me`. An object's owner lists its grants
with `GET /v1/grants?object=space:work` (also `agent:<agent id>`, `tag:<space>:<tag>`, `node:<id>`) and removes
one with `rostr grant rm <grant id>`; the effect is immediate. A token is revoked with `rostr token rm <token id>`
(`DELETE /v1/tokens/<id>`; the id is printed when the token is made, and `rostr me --json` lists the ids of your
own). Every issue and revoke is in the event log (`grant_issued`, `grant_revoked`, `credential_added`,
`credential_revoked`).

**Tokens and scope.** `rostr token create [--principal <id>] [--scope viewer|member|operator|owner]` makes
a token for yourself, for a service (space owners) or for one of your nodes. A token's **scope** caps it
below the principal's grants: an owner can carry a `viewer`-scoped token in a dashboard, and a scoped
token can only create tokens of its scope or lower. The scope also caps what the principal owns; see
[Security model](#security-model).

## Security model

**What is protected, and how.**

- Every `/v1` endpoint needs a credential: a bearer token, or the `Tailscale-User-Login` header on the
  Tailscale listener only. Tokens are random (`rostr_` + 32 bytes), shown once, and stored only as SHA-256
  hashes. The server creates its SQLite database readable by its owner only (0600).
- **The Tailscale header is trusted on one port only.** With `ROSTR_TAILSCALE_PORT` set, the server opens a
  second listener where a request without a bearer token is the person whose linked login is in
  `Tailscale-User-Login`; the main port ignores that header completely, so a public reverse proxy in front
  of it can never pass one through. The listener binds `ROSTR_TAILSCALE_HOST`, `127.0.0.1` by default; the
  container image sets `0.0.0.0` and the compose file publishes the port on the host's `127.0.0.1` only. It is
  there for `tailscale serve` on the same host, which sets the header from the tailnet identity and removes
  copies sent by the client ([Tailscale Serve: identity
  headers](https://tailscale.com/docs/features/tailscale-serve#identity-headers)). Whatever else can reach that
  port can claim any login: do not publish it elsewhere, remember that containers on a Docker network the
  rostr container shares can reach it too (the compose file's own network holds only rostr), and never put
  `tailscale funnel` in front of it. The listener identifies a caller only when the request's `Host` is a
  `.ts.net` name or a loopback name (`localhost`, `127.0.0.1`, `[::1]`): `tailscale serve` arrives under the
  computer's `.ts.net` name, so a web page in a browser on the server's own computer cannot reach the listener
  under a name of its own (DNS rebinding) and claim a login. Login and claim values keep their exact case,
  including existing credentials: link the login exactly as Tailscale reports it. Tagged devices get no
  identity from Tailscale and need a token. Only the server owner links logins to people.
- A Tailscale identity rides on every request the browser sends through `tailscale serve`, so a page on
  another site could try to post as that person: their `POST`s must be `content-type: application/json`
  (other methods and JSON need a CORS preflight that only `ROSTR_CORS_ORIGINS` pass), and the status page
  cannot be framed.
- One function decides every request (`shared/access.js`, unit-tested): a live grant whose subject is the
  caller, whose object covers the agent, space or node, and whose role includes the verb, capped by the
  token's scope. Lists and the event stream return only what the caller may `see`; addresses only to
  `contact`.
- **A token's scope also caps what its principal owns.** A scoped token cannot enrol computers, mint a
  computer's token or grant on its computers unless it is scoped `owner`; it can revoke only itself and
  tokens no wider than itself. The server owner can revoke any token. A space owner can create or revoke a
  service's token only when they hold `owner` on every object that service has a grant on (a service acts
  with all its grants).
- Things you cannot see are not revealed: an agent that reports to an agent in a hidden space shows
  `{hidden: true}`, and unknown and invisible targets get the same "not found"; `GET /v1/grants` and issuing
  or revoking a grant answer 404, not 403, for an object you cannot see. Event data about channels and
  addresses is reduced for callers without `contact`, and grant and untracked-pane events reach only those
  who could read them through the API.
- **An open stream follows access as it changes**: on `GET /v1/stream`, grants issued or revoked apply to
  the next event, and revoking the stream's token ends the stream; a revoked node token loses its WebSocket
  at once.
- **Reports-to and tags describe; they never grant** — with one exception you control: a tag grant
  (`--tag work:review`) covers every agent carrying that tag, so anyone with `operator` who adds the tag
  widens that grant. Use tag grants only for tags you reserve for access.
- **Links grant nothing**: an agent's `links` are shown to everyone who may see it, viewers included; whatever a
  link opens (a web terminal on the pane) must decide access itself.
- **Tokens are display-only and grant nothing**: an agent's `tokens` are shown to everyone who may see it.

**What a node can do.** A node's token is a principal of type node, so treat it like an operator's token
for that computer. It receives its own desired state and reports what it sees: instances, observed
channels, sessions, usage numbers. It may change what should be only for agents on its own computer: register
any coding agent it sees running in its host that no agent is bound to (into a space it accepts where an
operator of the space agreed to it: it already runs a live agent an operator placed there, or it holds
`operator` on the space itself; with one of its own profiles where the host launches; a worktree's agent into
its manager's space); and, only from a deliberate action it saw in herdr while it ran, add or remove a Buzz
channel attached or detached by hand, retire an agent whose pane or workspace was closed by hand or, when its
`relaunch_on_exit` is false, whose program ended, and retire its
agents when herdr reports their worktree removed. In a host that describes its agents and keeps a record
(T3 Code) it keeps its agents' name, kind, folder, profile and workspace label equal to their instances',
retires an agent whose instance the host says its owner ended, and brings back one the host shows again.
It sets an agent's reports-to only when it has none (never
overwriting or clearing one). A compromised node token can therefore add agents to, and retire agents from, that
computer within those spaces, but never elsewhere: a node token opens only the nodes' WebSocket, never the REST
API, so a grant to a node is no more than this consent. Placing an agent on a computer needs
`operator` on the space and ownership of (or `operator` on) the node, and the computer's own
`accepted_spaces` is final: the server cannot make a computer run agents for a space it did not accept.
With auto-sleep enabled, a node can also request sleep for an eligible agent it runs, or report that an
agent woke on that computer. The server rechecks the report before recording sleep. The node cannot change
the global policy; it gets the current value in its desired state.

**What rostr doesn't hold, and why.** rostr isn't a transcript store: it keeps no conversations, outputs or
messages, because that isn't its job, not as a privacy rule. Short display text that plugins put in herdr
(tokens such as a prompt's first line or a terminal title) is relayed as-is, visible to whoever can see the
agent; so is a T3 Code thread's title, which is its agent's name and its channel's label. Launch profiles (commands, accounts, environment) and channel secrets stay in each computer's
`node.toml` and channel files. A T3 Code node's sign-in to its environment (read-only, in `node.<name>.host.json`
beside its config, 0600) stays on its computer too: the server never sees it, and it lets its holder read
that environment's projects and threads, so guard it like the node token. `contact` tells a caller *how* to
reach an agent; actually running `herdr …`, `t3 …` or `ssh …` still needs that caller's own access to the
computer. rostr never sends prompts, and never starts or stops herdr or T3 Code.

**What is open.** `GET /health` (issues name nodes and agents unless `ROSTR_HEALTH_DETAIL=0`),
`GET /metrics` (agent and space names, token and cost totals), `GET /openapi.yaml` and the status page
shell `GET /` need no token. Restrict `/health` and `/metrics` at your proxy to your network and
monitoring. Browsers may call the API only from origins in `ROSTR_CORS_ORIGINS`.

**Your part.** A token is a password: keep it in a file only its user can read (rostr writes node
tokens with mode 0600), give services the lowest role and a scoped token, prefer expiring grants for
temporary access, and revoke what you no longer use. Run the server behind TLS.

**Reporting a vulnerability.** Report it privately through the repository's Security tab on GitHub ("Report a
vulnerability"), not in a public issue.

## Monitoring

rostr sends no alerts. Point your monitoring at `GET /health`, which answers HTTP 200 with
`{"status":"ok"|"degraded"|"critical","issues":[{reason, node, agent, …}]}`:

| status | when |
|---|---|
| `ok` | nothing below |
| `degraded` | an enabled agent missing for > 5 min, a conflict, a node disconnected or silent for 90 s (`stale`), a launch refused in the last hour, a configured channel of a running agent not attached for > 5 min |
| `critical` | a node silent for 10 min (`offline`) with enabled agents |

A computer that sleeps (a laptop) can say so with `may_sleep = true` in its `node.toml`: while it is not
online, it is not counted `stale` or `offline` and its agents are not counted missing or `node_offline`. It
still shows `offline` (the status page adds "sleeping") and its agents `node_offline`; once it is back
online every rule applies to it as usual.

`GET /metrics` serves `rostr_agent_up`, `rostr_node_connected`, `rostr_node_last_seen_seconds`,
`rostr_conflicts`, `rostr_untracked`, `rostr_channels`, `rostr_usage_tokens_total{space,agent,role,type}` and
`rostr_usage_cost_usd_total{space,agent,role}` (over the retained usage buckets; read at most once a minute, so
up to a minute old) in Prometheus text format. Both endpoints are unauthenticated: expose them only where your
monitoring needs them. `GET /v1/usage` returns at most 10000 rows (a 400 with the error `too_many_rows` beyond that: narrow the
window, filter, or group by fewer keys).

## Configuration

**Server** (environment): `ROSTR_DB` (SQLite file), `PORT` (8787), `HOST` (bind address of the main port,
`0.0.0.0`), `ROSTR_SPACES` (`slug:Name,…`, read by `init`, which requires at least one space),
`ROSTR_CORS_ORIGINS`, `ROSTR_TAILSCALE_PORT` (unset: off; a port for the Tailscale listener, where
`Tailscale-User-Login` identifies callers; reachable only by `tailscale serve` on the host, see
[Sign in with Tailscale](#sign-in-with-tailscale-optional)), `ROSTR_TAILSCALE_HOST` (bind address of that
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

[register]                           # optional: register every agent this node sees in herdr
space = "personal"                   # space for an agent with no manager (one of accepted_spaces)
profiles = { omp = "omp", claude = "claude" }  # profile a registered agent is relaunched with, per kind
[register.paths]                     # optional: another space for agents in a folder (the longest match wins)
"/home/alice/work" = "work"

[links]                              # optional: links shown on each agent, filled for its pane
web = "https://workstation.example.net:7317/?pane={pane_id}"
```

A T3 Code node (see [Hosts](#hosts)) has no profiles and no channel settings:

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

## Development

```bash
npm ci && npm test           # unit tests
test/harness/run             # end-to-end scenarios in throwaway Docker containers, all at once
test/harness/run -j 1 exits  # the named scenarios; -j N: at most N at a time
test/harness/run --shell     # a sandbox with its own herdr, rostr server and node
```

The harness bind-mounts this computer's `herdr` binary and runs each scenario in its own container
with fake agents, a fake Buzz bridge and, for the `t3` scenario, a fake T3 Code environment
(`test/harness/bin/fake-t3`); it touches nothing else on the machine. Each scenario's
output goes to its own log; the runner prints a line per scenario as it finishes and the whole log of
each failure. The harness shortens the node's timings through four environment variables the node
reads once at start (unset in production, which keeps the defaults): `ROSTR_IDLE_PASS_MS` (the idle
pass, 10000), `ROSTR_HOLD_MS` (the hold before relaunching an agent that quit in a pane left open,
20000), `ROSTR_DETECT_POLL_MS` (how often a launch checks whether herdr detected the agent, 3000) and
`ROSTR_DESIRED_WAIT_MS` (how long a starting client waits for the server's state before it uses its cached
copy, 15000).
`test/harness/trial up|check|down` runs real agents (your `omp` and `claude` logins) in a separate
herdr session and checks they survive a herdr kill. GitHub Actions runs the unit tests and the
harness on every push and pull request.

Layout: `shared/` (pure policy: reconcile, access, kinds), `server/` (API, WebSocket hub,
SQLite model), `node/` (the client: the loop, the host adapters in `node/hosts/`, the channel plug-ins in
`node/channels/`), `herdr-plugin/` (the herdr plugin manifest: startup hook and actions that run `node/`),
`bin/` (CLI and `rostr-node`), `web/` (status page), `skills/` (agent skill), `deploy/` (Docker), `test/harness/`.

A host is one adapter: a directory in `node/hosts/` listed in `node/hosts/index.js`, exporting its `type`, its
`traits` (what rostr can ask of it and whose word an agent's description is), its `[host]` settings and
`open()`, which returns `observe()` and one method per thing it `can` do. `node/hosts/contract.js` holds the
checks every adapter's tests run; nothing outside an adapter's directory knows its host, and the server, the
API and the CLI never name one. A host with its own way to reach an agent adds a channel type in `node/channels/`.

## Glossary

| term | meaning |
|---|---|
| **agent** | A long-running coding agent (Claude Code, Codex, Pi, omp) that rostr knows should exist: its kind, folder, computer, launch profile, space. |
| **kind** | Which program the agent is: `claude`, `codex`, `pi` or `omp`, the ones rostr can start again; a host rostr starts nothing in may report any other. |
| **node** | A computer as rostr sees it — more exactly one host on a computer (a herdr session, a T3 Code environment), with the client that runs for it. |
| **host** | The system a node's agents run in: herdr, where rostr launches and names them, or T3 Code, where it reads them. See [Hosts](#hosts). |
| **client**, `rostr-node` | The program on each computer that makes its host match what should run where it can, and reports back. Started by the herdr plugin; for T3 Code, by a service of yours. |
| **herdr session** | One herdr server on a computer (`default`, or a named one like `work2`). Each has its own rostr node. |
| **space** | A group of agents with its own access, e.g. `personal`, `work`. Every agent is in exactly one. |
| **principal** | Anyone or anything that calls the API: a person, a service, an agent or a node. |
| **credential**, **token** | How a principal proves who it is: a bearer token, or a linked Tailscale login on the Tailscale listener. |
| **Tailscale listener**, **Tailscale login** | The optional second port (`ROSTR_TAILSCALE_PORT`) behind `tailscale serve` on the server's host, where the `Tailscale-User-Login` header identifies a person; a login is a Tailscale user name (e.g. `bob@example.net`) that the server owner linked to one person. |
| **grant** | One permission: a principal (or a claim) gets a role on a space, agent, tag or node. |
| **role** | `viewer` < `member` < `operator` < `owner`; each adds a verb (see, contact, manage, admin). |
| **scope** | A cap on one token, below what its principal's grants allow. |
| **claim**, **join rules** | A fact about a login (e.g. its Tailscale domain); a space's join rules say which claims may be granted on it. |
| **profile** | A named way to launch an agent on one computer (`argv`, `env`), defined in that computer's `node.toml`. Only its name leaves the computer. |
| **desired state** | The agents that should run on a node, pushed from the server to the client. |
| **instance**, **observed** | What the client actually sees in its host: herdr panes with agents, T3 Code threads, their status and session. |
| **binding** | Which instance (herdr pane, T3 Code thread) an agent currently lives in. |
| **untracked** | An agent running in a host that rostr has no record of. With `[register]` the client registers it; without, it is shown and left alone. |
| **conflict** | One agent apparently running in two panes. Reported, never resolved for you. |
| **adopt** | Register an agent that is already running in an instance, instead of launching a new one. |
| **thread**, **settle** | T3 Code's unit of work with one agent, and what its owner does when it is finished. An unsettled thread is an agent; settling it retires the agent, reopening it restores the same one. |
| **register** | What the client does with `[register]`: adopt an untracked agent it sees, by itself, as an agent on its computer, retired when its program ends. |
| **hand close** | A pane or workspace you close in herdr while it runs and the client watches; retires the agent in it. A crash, an exit or a herdr restart is not one. |
| **relaunch on exit** | An agent's `relaunch_on_exit`: true, its program ending brings it back; false (registered agents), ending it while the client watches retires it. herdr restarts bring both back. |
| **retire** | Remove an agent from what should run; rostr leaves its pane alone and keeps its history. |
| **channel** | A way to reach an agent. `herdr-pane` and `t3-thread` are observed; `buzz` is configured (a bridge the client runs). Its `label` says where in one line. |
| **contact** | The address-book answer for an agent: its channels and ready-made commands. |
| **reports to** | The one agent or person an agent works for. Describes only; grants nothing. |
| **worker** | An agent the client registered in a herdr worktree that belongs to another agent; it reports to that agent. |
| **tag** | A free-form label on an agent, for filtering — and for tag grants, if you make any. |
| **accepted spaces** | The spaces a computer agrees to run agents for (`node.toml`); final, whatever the server says. |
| **report** | What the client sends the server after each pass: instances, sessions, results, usage, changes it saw. |
| **event** | One line in the append-only log of what happened (`launched`, `grant_issued`, …). |
| **usage role** | Where tokens were spent: `main` (the agent), `advisor`, `subagent` (omp's in-process helpers), `helper`. |

## License

MIT. See [`LICENSE`](LICENSE).
