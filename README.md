# rostr

A registry, reconciler and address book for long-running coding agents (Claude Code, Codex, Pi, omp)
that live in [herdr](https://github.com/herdrdev/herdr) panes on one or more computers.

You tell rostr which agents should exist — in which folder, on which computer, launched how. A small
client on each computer makes herdr match: it launches what is missing, puts agents back after a
herdr restart or a crash with their own session, name and label, and never starts a duplicate. rostr
also keeps the current way to reach every agent (its pane, its Buzz channel, ready-made commands), so
scripts look addresses up instead of guessing them.

rostr never sends prompts or carries messages, and never starts or stops herdr itself.

```mermaid
flowchart LR
  subgraph computer[each computer]
    H[herdr server] -- "startup hook" --> C[rostr-node]
    C -- "herdr socket: observe, launch, rename" --> H
    C -- "channel plug-ins (e.g. Buzz bridge)" --> B[bridges]
  end
  C <-- "WebSocket: desired state ⇄ report" --> S[rostr server<br/>REST API · SQLite]
  S --> U[status page · rostr CLI · your scripts]
```

## What it does

- **Registry.** Agents, the computers (nodes) that run them, and spaces that group them. Each agent
  has a kind (`claude`, `codex`, `pi`, `omp`), a folder, a launch profile, an optional workspace label
  and the last session it reported.
- **Reconciler.** `rostr-node` runs next to herdr on every computer. On every herdr event and at
  least every 30 s it compares what should run with what herdr shows, then launches, renames,
  relabels or relaunches. It resumes the recorded session, or continues the newest session in the
  folder when none was recorded. An agent that quits in a pane left open is relaunched there after
  20 s, so you can restart it by hand first. Conflicts (one agent in two panes) and untracked agents
  are reported, never resolved for you.
- **Address book.** `GET /v1/agents/:ref/contact` returns every channel of an agent with its state
  and, for herdr panes, runnable commands (`herdr agent prompt …`, prefixed with `ssh` for other
  computers).
- **Channels.** A channel type is a plug-in on the client. `herdr-pane` is observed (the agent's
  current pane). `buzz` is configured: the node runs a [herdr-buzz](https://github.com/frankjoshua/herdr-buzz)
  bridge on the agent's pane, keeps it attached across restarts and relaunches, and reports its state.
  The server stores channel settings as opaque JSON and never interprets them.
- **Hand changes are kept.** The client may change what should be only from a deliberate action it
  saw in herdr: a Buzz bridge attached by hand on an agent's pane is saved as that agent's channel,
  one detached by hand is removed. Crashes, restarts and closed panes are never read as decisions.
- **Access.** Spaces hold agents. Grants give a person, a service or a claim (e.g. a Tailscale
  domain) a role on a space, a tag, an agent or a node: `viewer` (see), `member` (+ contact),
  `operator` (+ manage), `owner` (+ admin). Credentials are bearer tokens, or Tailscale identity
  behind `tailscale serve`. See [Access and grants](#access-and-grants) and
  [Security model](#security-model); terms are in the [Glossary](#glossary).
- **Status page.** `GET /` serves a read-only page: every agent with its status and channels, the
  computers, copyable herdr commands and the live event stream. Paste a token to use it.

## Set up

You need Node.js 22 (or Docker) for the server, and herdr ≥ 0.8.2 plus Node.js 22 on each computer that
runs agents. The server can run anywhere the computers can reach; one computer can do both.

### 1. Run the server (once)

```bash
git clone <this repo> rostr && cd rostr
ROSTR_SPACES="personal:Personal,work:Work" docker compose -f deploy/docker-compose.yml up -d --build
docker exec rostr node server/index.js init --owner alice     # prints the owner token once: keep it
```

Without Docker: `npm ci`, then `ROSTR_DB=rostr.db node server/index.js init --owner alice` and
`ROSTR_DB=rostr.db node server/index.js`. If computers connect from elsewhere, put it behind a TLS proxy
with WebSocket support and a read timeout above 20 s. Check: `curl -s https://rostr.example.net/health`.

### 2. Add rostr to each computer's herdr

Run these on the computer, with `ROSTR_URL` and an owner token in `ROSTR_TOKEN`. Nothing here restarts
herdr or touches the agents already running in it.

1. **Get the client.**
   ```bash
   git clone <this repo> ~/rostr && cd ~/rostr && npm ci
   ln -s ~/rostr/bin/rostr ~/.local/bin/rostr      # optional: the CLI on PATH
   ```
2. **Register the computer** and write its config (the node token is printed once):
   ```bash
   curl -s -X POST -H "authorization: Bearer $ROSTR_TOKEN" -H 'content-type: application/json' \
     -d '{"name":"workstation","ssh_target":"alice@workstation"}' "$ROSTR_URL/v1/nodes"   # → {id, token}
   bin/rostr-node enroll "$ROSTR_URL" <node id> <node token>   # writes ~/.config/rostr/node.toml + node.token
   ```
3. **Say what it runs.** In `~/.config/rostr/node.toml`, set `accepted_spaces` and add one
   `[profiles.<name>]` per way you launch an agent (see [Configuration](#configuration)).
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
   computer's `state` is `online` in `curl -s -H "authorization: Bearer $ROSTR_TOKEN" $ROSTR_URL/v1/nodes`.

To remove rostr from a computer: `herdr plugin unlink rostr`, then stop the client with `kill $(jq -r .pid
~/.local/state/herdr/plugins/rostr/loop.pid)` (and each other session's `sessions/<name>/loop.pid` there). Its
agents keep running; herdr just stops being reconciled.

#### Several herdr sessions on one computer

Each herdr session (`herdr --session work2`) gets its own rostr node: its own computer entry, config, token
and state. The plugin is linked once for all sessions; its startup hook and actions start the node of the
session they run in, and do nothing in a session without a config file. To add one for session `work2`:

```bash
curl -s -X POST -H "authorization: Bearer $ROSTR_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"workstation-work2","ssh_target":"alice@workstation"}' "$ROSTR_URL/v1/nodes"   # → {id, token}
bin/rostr-node enroll "$ROSTR_URL" <node id> <node token> --session work2   # writes node.work2.toml + node.work2.token
# set accepted_spaces and [profiles.*] in ~/.config/rostr/node.work2.toml, then start it without a restart:
herdr --session work2 plugin action invoke reconcile --plugin rostr
```

Its loop keeps its files in `~/.local/state/herdr/plugins/rostr/sessions/work2/` (`loop.log`, `loop.pid`, …);
the default session's node keeps `node.toml`, `node.token` and the state directory itself. `rostr-node run
--session work2` runs that node in the foreground.

### 3. Add agents

```bash
rostr agent add --space work --name reviewer --kind claude --node <node id> --profile claude --cwd ~/src/app
rostr agents
rostr contact reviewer
```

Agents already running in herdr can be adopted instead: `rostr adopt --node <id> --pane w3:p1 --space work
--name reviewer --profile claude`. (The herdr action *rostr: adopt this pane* does the same when
`ROSTR_TOKEN` is set in herdr's environment.)

### Agent skill

[`skills/rostr/SKILL.md`](skills/rostr/SKILL.md) teaches coding agents to use rostr: find and reach agents,
change them, read usage, add rostr to a computer and troubleshoot it. It is optional; install it into
your agents with:

```bash
npx skills add ~/rostr --skill rostr -g -y
```

## CLI

`bin/rostr` is a thin client of the REST API (`ROSTR_URL`, `ROSTR_TOKEN`): `contact`, `agents`, `usage`,
`agent show|add|edit|retire`, `adopt`, `channel add|rm`, `principal add`, `token create`, `grant add|rm`.
`rostr usage --since 7d --by agent,model` prints tokens and cost per group with a total.
`rostr agent edit dev --reports-to CTO` records who an agent reports to (an agent, or a person's principal
id; `none` clears it); `rostr agents` shows it in the REPORTS TO column, `rostr agent show` in full.
`bin/rostr --help` lists the options. Exit codes: 0 ok, 1 not found / conflict / error, 2 forbidden,
64 usage.

## API

The full contract is [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1), also served by the server at
`GET /openapi.yaml`; `server/openapi.test.js` checks the server against it. In short:

| | |
|---|---|
| `GET /v1/me`, `GET/POST /v1/spaces` | the caller; spaces |
| `GET/POST /v1/agents`, `GET/PUT/PATCH /v1/agents/:ref`, `POST /v1/agents/:ref/retire`, `POST /v1/agents/adopt` | agents (`:ref` is an id or a unique name); `reports_to` is set on create, PUT or PATCH |
| `GET /v1/agents/:ref/contact[?type=]` | how to reach an agent |
| `POST /v1/agents/:ref/channels`, `PUT/DELETE /v1/agents/:ref/channels/:id` | configured channels |
| `GET/POST /v1/nodes`, `GET /v1/nodes/:id` | computers; enrolment returns the node token once |
| `POST /v1/principals`, `POST/DELETE /v1/tokens`, `GET/POST/DELETE /v1/grants` | people, services, tokens, grants |
| `GET /v1/events`, `GET /v1/stream` | the event log; Server-Sent Events of the same, plus live `usage` frames (deltas, not stored) |
| `GET /v1/usage[?from=&to=&space=&agent=&node=&by=]` | token usage and cost summed per `by` keys (default per agent, last 24 h) |
| `GET /v1/node` | the nodes' WebSocket (node tokens only) |
| `GET /health`, `GET /metrics`, `GET /`, `GET /openapi.yaml` | health, Prometheus metrics, status page, this contract (no token) |

**Reports to.** Each agent may name one agent or person it reports to, in any space. It only describes;
it grants nothing. Setting it needs `operator` on the agent and a target you can see: a live agent that
does not already report to this one (directly or through others), or a person with a grant on the
agent's space. Agent views show `reports_to` as `null`, `{type: "agent", principal_id, agent_id, name,
space, retired}`, `{type: "person", principal_id, name}`, or `{hidden: true}` for an agent you cannot
see. A node registers worktree workers itself (reporting to the agent the worktree's label names, or the one
in its repo's main checkout), links its agents that have none, and retires agents whose worktree it saw removed.

**Events** (`GET /v1/events`, `GET /v1/stream`): agent changes (`agent_created`, `adopted`, `agent_changed`,
`agent_retired`, `reports_to_changed` with `{old, new}` principal ids and `by: "node"` when a node set it,
`session_recorded`), channels (`channel_*`, `address_changed`), what nodes saw (`status_changed`,
`conflict`, `untracked_seen`, `launched`, `resumed`, `launch_failed`, `launch_refused`, `renamed`,
`relabeled`, `exited`), nodes (`node_*`) and access (`principal_created`, `credential_*`, `grant_*`).

## Access and grants

Everything that calls the API is a **principal**: a person, a service (a script, a dashboard), an agent
or a node. A principal can do nothing until a **grant** gives it a **role** on an **object**:

| role | adds | lets you |
|---|---|---|
| `viewer` | `see` | list agents: status, folder, profile name, session, notes, tags, reports-to, channel types and states (not their settings); read events and usage |
| `member` | `contact` | read an agent's channels and the commands to reach it |
| `operator` | `manage` | add, adopt, edit, enable/disable, retire agents; add or remove channels |
| `owner` | `admin` | issue and revoke grants on the object; owners of a **space** also create people, services and service tokens |

The object is a **space** (every agent in it), one **agent**, a **tag** in a space (every agent in that
space carrying the tag) or a **node** (every agent placed on that computer). Roles add up across
grants; there are no deny rules. Grants can expire. The server's first owner (from `init`) owns every
space it creates; only that owner creates spaces.

**Give a service read access to one space** (for example a dashboard):

```bash
rostr principal add --type service --name dashboard --scope viewer   # prints its id and first token, once
rostr grant add --principal <principal id> --role viewer --space work [--expires 2027-01-01T00:00:00Z]
```

Hand the token to the service out of band (an env file it alone can read). Use the same pattern for a
script that must reach agents (`--role member`) or change them (`--role operator`). Narrower objects
work the same way: `--agent reviewer` (a name or id), `--tag work:review`, `--node <node id>`.

**A person**: `rostr principal add --type person --name bob` and grant as above; with `tailscale serve`
in front, pass `tailscale_login` (API) so bob's Tailscale login identifies him without a token. To admit
everyone with a given Tailscale login domain instead of naming each person, the space's `join_rules`
must allow it (e.g. `{"tailscale": {"domain": ["example.net"]}}`, set when the space is created); then
`rostr grant add --claim tailscale:domain=example.net --role viewer --space work`.

**Check and revoke.** A principal sees its own grants with `GET /v1/me`. An object's owner lists its grants
with `GET /v1/grants?object=space:work` (also `agent:<agent id>`, `tag:<space>:<tag>`, `node:<id>`) and removes
one with `rostr grant rm <grant id>`; the effect is immediate. A token is revoked with
`DELETE /v1/tokens/<id>`. Every issue and revoke is in the event log (`grant_issued`, `grant_revoked`,
`credential_added`, `credential_revoked`).

**Tokens and scope.** `rostr token create [--principal <id>] [--scope viewer|member|operator|owner]` makes
a token for yourself, for a service (space owners) or for one of your nodes. A token's **scope** caps it
below the principal's grants: an owner can carry a `viewer`-scoped token in a dashboard, and a scoped
token can only create tokens of its scope or lower.

## Security model

**What is protected, and how.**

- Every `/v1` endpoint needs a credential: a bearer token, or the `Tailscale-User-Login` header, which is
  trusted only from the proxy address in `ROSTR_TRUSTED_PROXY`. Tokens are random (`rostr_` + 32 bytes),
  shown once, and stored only as SHA-256 hashes.
- One function decides every request (`shared/access.js`, unit-tested): a live grant whose subject is the
  caller, whose object covers the agent, space or node, and whose role includes the verb, capped by the
  token's scope. Lists and the event stream return only what the caller may `see`; addresses only to
  `contact`.
- Things you cannot see are not revealed: an agent that reports to an agent in a hidden space shows
  `{hidden: true}`, and unknown and invisible targets get the same "not found".
- **Reports-to and tags describe; they never grant** — with one exception you control: a tag grant
  (`--tag work:review`) covers every agent carrying that tag, so anyone with `operator` who adds the tag
  widens that grant. Use tag grants only for tags you reserve for access.

**What a node can do.** A node's token is a principal of type node, so treat it like an operator's token
for that computer. It receives its own desired state and reports what it sees: instances, observed
channels, sessions, usage numbers. It may change what should be only for agents on its own computer and
only from a deliberate action it saw in herdr: add or remove a Buzz channel attached or detached by hand;
register a worktree worker (only into a space where an operator already placed an agent on that node, with
one of its own profiles); set an agent's reports-to when it has none (never overwrite or clear one); and
retire its agents when herdr reports their worktree removed. Placing an agent on a computer needs
`operator` on the space and ownership of (or `operator` on) the node, and the computer's own
`accepted_spaces` is final: the server cannot make a computer run agents for a space it did not accept.

**What rostr never holds.** No prompts, transcripts or messages: usage is numbers only. Launch profiles
(commands, accounts, environment) and channel secrets stay in each computer's `node.toml` and channel
files. `contact` tells a caller *how* to reach an agent; actually running `herdr …` or `ssh …` still
needs that caller's own access to the computer. rostr never sends prompts, and never starts or stops herdr.

**What is open.** `GET /health` (issues name nodes and agents unless `ROSTR_HEALTH_DETAIL=0`),
`GET /metrics` (agent and space names, token and cost totals), `GET /openapi.yaml` and the status page
shell `GET /` need no token. Restrict `/health` and `/metrics` at your proxy to your network and
monitoring. Browsers may call the API only from origins in `ROSTR_CORS_ORIGINS`.

**Your part.** A token is a password: keep it in a file only its user can read (rostr writes node
tokens with mode 0600), give services the lowest role and a scoped token, prefer expiring grants for
temporary access, and revoke what you no longer use. Run the server behind TLS.

## Monitoring

rostr sends no alerts. Point your monitoring at `GET /health`, which answers HTTP 200 with
`{"status":"ok"|"degraded"|"critical","issues":[{reason, node, agent, …}]}`:

| status | when |
|---|---|
| `ok` | nothing below |
| `degraded` | an enabled agent missing for > 5 min, a conflict, a node disconnected or silent for 90 s (`stale`), a launch refused in the last hour, a configured channel of a running agent not attached for > 5 min |
| `critical` | a node silent for 10 min (`offline`) with enabled agents |

`GET /metrics` serves `rostr_agent_up`, `rostr_node_connected`, `rostr_node_last_seen_seconds`,
`rostr_conflicts`, `rostr_untracked`, `rostr_channels`, `rostr_usage_tokens_total{space,agent,role,type}` and
`rostr_usage_cost_usd_total{space,agent,role}` (over the retained usage buckets) in Prometheus text format. Both endpoints
are unauthenticated: expose them only where your monitoring needs them.

## Configuration

**Server** (environment): `ROSTR_DB` (SQLite file), `PORT` (8787), `HOST`, `ROSTR_SPACES`
(`slug:Name,…`, read by `init`), `ROSTR_CORS_ORIGINS`, `ROSTR_TRUSTED_PROXY` (address of a `tailscale
serve` proxy whose `Tailscale-User-Login` header is trusted), `ROSTR_HEALTH_DETAIL` (`0` hides agent
names and attach errors in `/health`), `ROSTR_EVENT_RETENTION_DAYS` (90), `ROSTR_USAGE_RETENTION_DAYS` (400).

**Node** (`~/.config/rostr/node.toml`, or `node.<session>.toml` for a named herdr session, written by `rostr-node
enroll`; launch profiles and channel settings never leave the computer):

```toml
server = "https://rostr.example.net"
node_id = "…"
token_file = "~/.config/rostr/node.token"
ssh_target = "alice@workstation"     # optional: contact commands for other computers start with ssh
herdr_session = "default"            # the file's session (node.work2.toml: "work2", the default there)
accepted_spaces = ["personal", "work"]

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

[workers]                            # optional: register agents started in herdr worktrees
label = '^([A-Za-z][A-Za-z_]*)-[0-9]+$'   # worktree workspace label; group 1 names the agent they report to
repo = true                          # else: the agent whose folder is the worktree's repo (label and/or repo)
profiles = { claude = "claude" }    # profile a registered worker is relaunched with, per kind
```

Token usage: every 30 s pass the node reads the new lines of each bound agent's own session files
(omp: `~/.omp/agent/sessions`, with advisors and subagents; Claude Code: `projects/` in the profile's
`CLAUDE_CONFIG_DIR` or `~/.claude`; Codex: `sessions/` in `CODEX_HOME` or `~/.codex`) and reports only
numbers: tokens and cost per session, role, model and hour. omp records its own cost; Claude Code and
Codex are priced from `[usage.prices]`, and a model without a price has an unknown cost. Read
positions live in `usage.json` in the node's state directory; deleting it rereads the files to the
same totals.

Worktree workers: with `[workers]`, an agent someone starts in a herdr linked worktree (`herdr
worktree create`) whose workspace label matches `label` is registered by the node as an agent named
after the label, in the space of the agent named by the pattern's first group (matched
case-insensitively among this node's agents; none or several → nothing), reporting to it. A kind
without a `profiles` entry is skipped. An agent already running in such a worktree gets that link only
while it reports to no one; the node never overwrites or clears a link. A registered worker is
relaunched like any agent; when herdr reports its worktree removed (`herdr worktree remove`), the node
has its agents retired and never relaunches them (the removed paths live in `removed-worktrees.json`
in the state directory until no agent is in them, at most 7 days). With `repo = true`, a worktree that no `label`
match resolves reports to the one agent of this node whose folder is the repo's main checkout. Each agent
started in a worktree is registered, so two in one worktree become `name` and `name-2`.

## Development

```bash
npm ci && npm test           # unit tests
test/harness/run             # end-to-end scenarios in throwaway Docker containers
test/harness/run --shell     # a sandbox with its own herdr, rostr server and node
```

The harness bind-mounts this computer's `herdr` binary and runs each scenario in its own container
with fake agents and a fake Buzz bridge; it touches nothing else on the machine.
`test/harness/trial up|check|down` runs real agents (your `omp` and `claude` logins) in a separate
herdr session and checks they survive a herdr kill. GitHub Actions runs the unit tests and the
harness on every push and pull request.

Layout: `shared/` (pure policy: reconcile, access, names, kinds), `server/` (API, WebSocket hub,
SQLite model), `node/` (the client: loop, herdr adapters, channel plug-ins), `herdr-plugin/` (the herdr
plugin manifest: startup hook and actions that run `node/`), `bin/` (CLI and `rostr-node`), `web/` (status
page), `skills/` (agent skill), `deploy/` (Docker), `test/harness/`.

## Glossary

| term | meaning |
|---|---|
| **agent** | A long-running coding agent (Claude Code, Codex, Pi, omp) that rostr knows should exist: its kind, folder, computer, launch profile, space. |
| **kind** | Which program the agent is: `claude`, `codex`, `pi` or `omp`. |
| **node** | A computer as rostr sees it — more exactly one herdr session on a computer, with the client that runs for it. |
| **client**, `rostr-node` | The program on each computer that makes herdr match what should run, and reports back. Started by the herdr plugin. |
| **herdr session** | One herdr server on a computer (`default`, or a named one like `work2`). Each has its own rostr node. |
| **space** | A group of agents with its own access, e.g. `personal`, `work`. Every agent is in exactly one. |
| **principal** | Anyone or anything that calls the API: a person, a service, an agent or a node. |
| **credential**, **token** | How a principal proves who it is: a bearer token, or a Tailscale login behind `tailscale serve`. |
| **grant** | One permission: a principal (or a claim) gets a role on a space, agent, tag or node. |
| **role** | `viewer` < `member` < `operator` < `owner`; each adds a verb (see, contact, manage, admin). |
| **scope** | A cap on one token, below what its principal's grants allow. |
| **claim**, **join rules** | A fact about a login (e.g. its Tailscale domain); a space's join rules say which claims may be granted on it. |
| **profile** | A named way to launch an agent on one computer (`argv`, `env`), defined in that computer's `node.toml`. Only its name leaves the computer. |
| **desired state** | The agents that should run on a node, pushed from the server to the client. |
| **instance**, **observed** | What the client actually sees in herdr: panes with agents, their status and session. |
| **binding** | Which herdr pane an agent currently lives in. |
| **untracked** | An agent running in herdr that rostr has no record of. Shown, never touched. |
| **conflict** | One agent apparently running in two panes. Reported, never resolved for you. |
| **adopt** | Register an agent that is already running in a pane, instead of launching a new one. |
| **retire** | Remove an agent from what should run; rostr leaves its pane alone and keeps its history. |
| **channel** | A way to reach an agent. `herdr-pane` is observed; `buzz` is configured (a bridge the client runs). |
| **contact** | The address-book answer for an agent: its channels and ready-made commands. |
| **reports to** | The one agent or person an agent works for. Describes only; grants nothing. |
| **worker** | An agent the client registered by itself because it runs in a herdr worktree that belongs to another agent. |
| **tag** | A free-form label on an agent, for filtering — and for tag grants, if you make any. |
| **accepted spaces** | The spaces a computer agrees to run agents for (`node.toml`); final, whatever the server says. |
| **report** | What the client sends the server after each pass: instances, sessions, results, usage, changes it saw. |
| **event** | One line in the append-only log of what happened (`launched`, `grant_issued`, …). |
| **usage role** | Where tokens were spent: `main` (the agent), `advisor`, `subagent` (omp's in-process helpers), `helper`. |
