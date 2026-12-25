# rostr setup

Setting up is for the people who run rostr. Do these steps only when the user asks; each needs the right
role, and none of them restarts herdr or touches agents already running.

## The CLI on a computer

```bash
git clone https://github.com/frankjoshua/rostr.git ~/rostr && cd ~/rostr && npm ci --ignore-scripts
ln -s ~/rostr/bin/rostr ~/.local/bin/rostr        # the CLI on PATH
mkdir -p ~/.config/rostr && install -m 600 /dev/null ~/.config/rostr/cli.env
```

`~/.config/rostr/cli.env` (or `$XDG_CONFIG_HOME/rostr/cli.env`) holds `KEY=VALUE` lines; the CLI reads only
`ROSTR_URL` and `ROSTR_TOKEN` from it, strips surrounding quotes, accepts an `export ` prefix and ignores
other lines. It is read only when `ROSTR_URL` is not in the environment, and an environment `ROSTR_TOKEN`
wins over the file's.

```
ROSTR_URL=https://rostr.example.net
ROSTR_TOKEN=rostr_…
```

Behind `tailscale serve` (see below) `ROSTR_TOKEN` can be left out: the Tailscale login identifies the
person. Check with `rostr me`.

## Add rostr to a computer's herdr

You need herdr ≥ 0.8.2, Node.js ≥ 22.13, and a CLI sign-in (a person's unscoped or `owner` token, or a linked
Tailscale identity). Set `ROSTR_NODE_URL` to the main rostr server URL reachable by the node, not the
Tailscale sign-in listener used by the CLI. Anyone with that sign-in can enroll a computer and owns it;
placing agents on it needs `operator` on the space and ownership of, or `operator` on, the node.

1. The client code: `git clone https://github.com/frankjoshua/rostr.git ~/rostr && cd ~/rostr && npm ci --ignore-scripts` (no compiled addon needed).
2. Register the computer and write its config. The node token is shown this once; pipe it from one command
   into the other, so it never sits on a command line:
   ```bash
   bin/rostr node add --name workstation --ssh-target alice@workstation | {
     read -r id token && printf '%s\n' "$token" | bin/rostr-node enroll "$ROSTR_NODE_URL" "$id"
   }   # enroll reads the token from standard input; writes ~/.config/rostr/node.toml + node.token (0600)
   ```
3. Edit `~/.config/rostr/node.toml`: `accepted_spaces` (spaces this computer runs agents for; final,
   whatever the server says), one `[profiles.<name>]` per way of launching an agent (`argv`, optional
   `env`), optionally `[register]` (`space`, `profiles` per kind, optional `label`, `repo`) so agents
   started by hand in herdr are registered, `[channels.buzz] bridge = "…/herdr-buzz/bin/bridge"` for Buzz
   channels, `[links]` for per-pane URLs, one `[[limits]] read = "…"` per tool (`codex`, `claude`,
   `antigravity`, `cursor`, `omp`) to report the usage limits of the accounts signed in there, and
   `may_sleep = true` on a laptop. The
   [configuration reference](../../../docs/configuration.md) has every key.
4. In `~/.config/herdr/config.toml` set `[session] resume_agents_on_restore = false`, so herdr does not
   restart agents itself with a bare `claude --resume` (rostr restarts them with their profiles).
5. Install herdr's integration per agent kind you run: `herdr integration install claude` (and `omp`,
   `codex`, `pi`), so herdr reports each agent's session and rostr can resume it.
6. Link the plugin and start the client now, without restarting herdr:
   ```bash
   herdr plugin link ~/rostr/herdr-plugin
   herdr plugin action invoke reconcile --plugin rostr   # starts rostr-node; herdr's startup hook does it later
   ```
7. Check: `~/.local/state/herdr/plugins/rostr/loop.log` shows `connected to …` and passes;
   `rostr get /v1/nodes` shows the computer `online`; `rostr agents --node workstation` lists its agents.
   Then add or adopt agents (`rostr agent add`, `rostr adopt`). With `[register]`, nothing is registered
   into a space until an operator has placed one agent of that space on the computer, or granted the node
   `operator` on the space.

To remove rostr from a computer: `herdr plugin unlink rostr`, then stop each loop (see
`troubleshoot.md`). Its agents keep running; herdr just stops being reconciled.

## Another herdr session on the same computer

Each herdr session (`herdr --session work2`) gets its own node: its own computer entry, config, token and
state. The plugin is linked once; its hook and actions start the node of the session they run in and do
nothing in a session without a config file.

```bash
bin/rostr node add --name workstation-work2 --ssh-target alice@workstation | {
  read -r id token && printf '%s\n' "$token" | bin/rostr-node enroll "$ROSTR_NODE_URL" "$id" --session work2
}   # node.work2.toml + node.work2.token
# set accepted_spaces and [profiles.*] in ~/.config/rostr/node.work2.toml, then:
herdr --session work2 plugin action invoke reconcile --plugin rostr
```

## A T3 Code environment

A T3 Code environment (≥ 0.1.13) gets a node of its own on the computer its server runs on. The client only
reads it, with a sign-in its owner approves; nothing restarts T3 Code or changes a thread.
Use the CLI sign-in and the main rostr server URL (`ROSTR_NODE_URL`) as above.

```bash
bin/rostr node add --name workstation-t3 --ssh-target alice@workstation | {
  read -r id token && printf '%s\n' "$token" |
    bin/rostr-node enroll "$ROSTR_NODE_URL" "$id" --host t3code --config ~/.config/rostr/node.t3.toml
}   # node.t3.toml + node.t3.token
```

1. In `node.t3.toml`: `[host] url` (the environment's own address, default `http://localhost:3773`; `home`
   too when its data directory is not T3's default), `accepted_spaces`, and `[register] space`.
2. `rostr grant add --principal <node id> --role operator --space <space>`: lets the node register its
   threads there. Without it they stay untracked.
3. For browser approval, run `bin/rostr-node login --config ~/.config/rostr/node.t3.toml`. Open the printed
   address in a browser signed in to the environment (or enter a T3 pairing code there), choose **Read only**,
   and approve. From another computer, paste the address the browser ends on back into the waiting command.
   Without a browser, pipe just a pairing code to `login --pairing-code-stdin`. On the environment's computer,
   for example, with `jq` (if T3 uses a custom data directory, pass `--base-dir <home>` to
   `t3 auth pairing create`):
   ```bash
   t3 auth pairing create --scope orchestration:read --json | jq -er .credential |
     bin/rostr-node login --pairing-code-stdin --config ~/.config/rostr/node.t3.toml
   ```
   Approving is the owner's decision: an agent does it only when the owner asked it to set this node up.
   Sign-in lasts 30 days; run `login` again to renew without restarting the node. Revoke it in T3's
   Settings → Sharing & access.
4. Keep `bin/rostr-node run --config ~/.config/rostr/node.t3.toml` running, e.g. as a systemd user service
   with `Restart=always` (the README has the unit).
5. Check: `rostr get /v1/nodes` shows the node `online` with `host.type` `t3code`; `rostr agents` lists the
   threads.

## Access and grants

Every caller is a principal (person, service, agent, node). A principal can do nothing until a grant gives
it a role on an object: a space (every agent in it), one agent, a tag in a space (`space:tag`, every agent
with that tag) or a node (every agent on that computer). Roles add up; there are no deny rules.

| role | lets you |
|---|---|
| `viewer` | list agents, status, folder, reports-to, links, tokens, channel types and states; read events and usage |
| `member` | + `contact`: channels and the commands to reach agents |
| `operator` | + add, adopt, edit, enable/disable, retire agents; add or remove channels |
| `owner` | + issue and revoke grants on the object; space owners also create people, services and service tokens |

```bash
rostr me                                                              # your own grants
rostr principal add --type service --name dashboard --scope viewer   # prints "<principal id> <token id> <token>" once
rostr principal add --type person --name bob
rostr grant add --principal <principal id> --role viewer --space work [--expires 2027-01-01T00:00:00Z]
rostr grant add --principal <principal id> --role member --agent reviewer   # or --tag work:review, --node <id>
rostr get '/v1/grants?object=space:work'                              # who has access (owner); also agent:<id>, tag:work:review, node:<id>
rostr grant rm <grant id>                                             # takes effect at once
rostr token create --scope viewer                                     # a token for yourself, capped at viewer; prints "<token id> <token>" once
rostr token rm <token id>                                             # revoke a token (rostr me --json lists the ids of your own)
rostr space add research --name Research                              # a new space (server owner only)
```

Give the lowest role that works and an expiry for temporary access. Hand a token over through a file only
its user can read (mode 0600), never in chat or a command line. Tag grants widen whenever an operator adds
the tag, so use them only for tags reserved for access. Reports-to, links and tokens grant nothing. A
token's scope also caps what its principal owns: enrolling a computer, minting a computer's token and granting
on your own computers need an unscoped or `owner`-scoped token, and a scoped token revokes only itself and
tokens no wider than itself.

## Sign in with Tailscale

Optional; tokens keep working everywhere. The server opens a second listener on `ROSTR_TAILSCALE_PORT` where
the `Tailscale-User-Login` header set by `tailscale serve` identifies the person; the main port ignores that
header. Whatever reaches that listener can claim any login, so it binds `ROSTR_TAILSCALE_HOST`, `127.0.0.1`
by default; in Docker the image sets `0.0.0.0` inside the container and the compose file publishes the port
on the host's `127.0.0.1` only. Never bind or publish it anywhere else.

1. Run the server with `ROSTR_TAILSCALE_PORT=8788`, then on its host: `tailscale serve --bg 8788` (never
   `tailscale funnel`).
2. The server owner links each person's login: `rostr principal tailscale <principal id> alice@example.net`
   (`none` unlinks). Only the server owner may link logins.
3. That person sets `ROSTR_URL=https://<host>.<tailnet>.ts.net` in `cli.env`, without a token, and checks
   `rostr me` (it shows the `tailscale login`). A login nobody linked gets 401 (exit 2).
