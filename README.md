# rostr

If you run coding agents across projects or computers, rostr shows which ones are working, which need you, and where to find them. In [T3 Code](https://github.com/pingdotgg/t3code) it lists your open threads without changing them. In [herdr](https://github.com/herdrdev/herdr), a terminal that groups agents into panes, it can also start agents and bring them back after a restart.

![The rostr status page: one working, one idle and one blocked agent on workstation, with the selected agent’s folder and model on the right.](docs/status.png)

The built-in status page is read-only. [dispatchr](https://github.com/frankjoshua/dispatchr) is a game-like view of the same agents. Neither view sends prompts.

## Quick start: list your first agent

Use one computer, Bash and Node.js 22.13 or newer. [Download the source](https://github.com/frankjoshua/rostr/archive/refs/heads/main.zip), unpack it and open a terminal in the folder containing `package.json`. Start with a new database and a host that is not already enrolled in rostr.

### Start a local registry

A **space** is a group of agents. Create one called `work` and start a server that only this computer can reach:

```bash
npm ci
export ROSTR_DB="$HOME/rostr.db" ROSTR_URL=http://127.0.0.1:8787
ROSTR_SPACES=work:Work node server/index.js init --owner alice
```

Save the `token` from the JSON output in your password manager. It grants owner access and is shown only once. Paste just its value (without quotes) at the prompt below. Keep using this shell.

```bash
HOST=127.0.0.1 node server/index.js > "$HOME/rostr-server.log" 2>&1 &
read -rs -p "Owner token: " ROSTR_TOKEN; echo; export ROSTR_TOKEN
read -r id token < <(bin/rostr node add --name workstation)
```

This creates a **node**, rostr’s record for one T3 Code environment or herdr session. Choose **one** path below.

### T3 Code: list an open thread

Open a thread in T3 Code 0.1.13 or newer. You do not need herdr. These steps use T3 Code’s default local address, `http://localhost:3773`.

```bash
printf '%s\n' "$token" | bin/rostr-node enroll "$ROSTR_URL" "$id" --host t3code --config ~/.config/rostr/node.t3.toml
unset token
bin/rostr grant add --principal "$id" --role operator --space work
```

In `~/.config/rostr/node.t3.toml`, replace the top-level `accepted_spaces = []` with `accepted_spaces = ["work"]`. Add this table at the end so the node registers the threads it sees:

```toml
[register]
space = "work"
```

```bash
bin/rostr-node login --config ~/.config/rostr/node.t3.toml
```

Open the address it prints and approve **Read only**. Then start the client:

```bash
bin/rostr-node run --config ~/.config/rostr/node.t3.toml > "$HOME/rostr-t3.log" 2>&1 &
bin/rostr agents
```

Your thread title appears in the `NAME` column after the first scan. If you see only the headings, run the list command again after five seconds.

### herdr: start an agent in a pane

Use a running herdr session (0.8.2 or newer) with Claude Code installed and signed in. You do not need T3 Code. This example starts Claude Code in the source folder; use a different absolute path for `--cwd` if you prefer.

```bash
printf '%s\n' "$token" | bin/rostr-node enroll "$ROSTR_URL" "$id"
unset token
```

In `~/.config/rostr/node.toml`, replace the top-level `accepted_spaces = []` with `accepted_spaces = ["work"]`. Add this launch profile at the end. It tells rostr which program to start:

```toml
[profiles.claude]
argv = ["claude"]
```

```bash
herdr plugin link "$PWD/herdr-plugin"
herdr plugin action invoke reconcile --plugin rostr
bin/rostr agent add --space work --name reviewer --kind claude --node "$id" --profile claude --cwd "$PWD"
bin/rostr agents
```

Look for `reviewer` on `workstation`. Once herdr detects Claude Code, `bin/rostr contact reviewer` prints its pane and the commands to reach it.

For either host, open <http://127.0.0.1:8787/> and sign in with the owner token to see the same list. For a permanent installation, see **Full setup** below (service startup, session restore, more computers and access for other people).

## Guides and reference

- <a name="what-it-does"></a><a name="hosts"></a>[How rostr works](docs/overview.md) · [What each host supports](docs/overview.md#hosts)
- <a name="cli"></a><a name="api"></a><a name="schedules"></a>[CLI](docs/cli.md) · [API](docs/api.md) · [Schedules](docs/api.md#schedules) · [OpenAPI contract](openapi.yaml)
- <a name="configuration"></a><a name="access-and-grants"></a>[Configuration](docs/configuration.md) · [Access and grants](docs/access.md)
- <a name="security-model"></a><a name="monitoring"></a>[Security model](docs/security.md) · [Monitoring](docs/monitoring.md) · [Report a vulnerability](SECURITY.md)
- <a name="development"></a><a name="glossary"></a>[Development and test harness](docs/development.md) · [Contributing](CONTRIBUTING.md) · [Glossary](docs/glossary.md) · [Agent skill](skills/rostr/SKILL.md)

<details>
<summary><strong>Full setup</strong> — Docker, remote computers, sign-in and running the client as a service</summary>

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
interval of the event stream's keepalive; 120 s is a good value. Disable response buffering for `/v1/stream`
(`proxy_buffering off;` in nginx or OpenResty) if the proxy ignores rostr's `X-Accel-Buffering: no` header.
The compose file publishes the main port on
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
3. Link each person's Tailscale login, as the server owner (see [Access and grants](docs/access.md)):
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
   you start in herdr yourself (see [Configuration](docs/configuration.md)).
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

</details>

## License

MIT. See [`LICENSE`](LICENSE).
