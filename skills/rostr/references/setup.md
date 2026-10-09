# rostr setup

Setting up is for the people who run rostr. Do these steps only when the user asks; each needs the right
role, and none of them restarts herdr or touches agents already running.

## The CLI on a computer

```bash
git clone <rostr repo> ~/rostr && cd ~/rostr && npm ci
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

You need herdr ≥ 0.8.2, Node.js 22, the server's URL and a person's token (any person may enrol a computer
and owns it; placing agents on it needs `operator` on the space and ownership of, or `operator` on, the node).

1. The client code: `git clone <rostr repo> ~/rostr && cd ~/rostr && npm ci`.
2. Register the computer and write its config (the node token is printed once; the CLI has no command for
   this, so use the API with your own token):
   ```bash
   curl -s -X POST -H "authorization: Bearer $ROSTR_TOKEN" -H 'content-type: application/json' \
     -d '{"name":"workstation","ssh_target":"alice@workstation"}' "$ROSTR_URL/v1/nodes"   # → {id, token}
   bin/rostr-node enroll "$ROSTR_URL" <node id> <node token>   # writes ~/.config/rostr/node.toml + node.token (0600)
   ```
3. Edit `~/.config/rostr/node.toml`: `accepted_spaces` (spaces this computer runs agents for; final,
   whatever the server says), one `[profiles.<name>]` per way of launching an agent (`argv`, optional
   `env`), optionally `[register]` (`space`, `profiles` per kind, optional `label`, `repo`) so agents
   started by hand in herdr are registered, `[channels.buzz] bridge = "…/herdr-buzz/bin/bridge"` for Buzz
   channels, `[links]` for per-pane URLs, and `may_sleep = true` on a laptop. The README's Configuration
   section has every key.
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
   into a space until an operator has placed one agent of that space on the computer.

To remove rostr from a computer: `herdr plugin unlink rostr`, then stop each loop (see
`troubleshoot.md`). Its agents keep running; herdr just stops being reconciled.

## Another herdr session on the same computer

Each herdr session (`herdr --session work2`) gets its own node: its own computer entry, config, token and
state. The plugin is linked once; its hook and actions start the node of the session they run in and do
nothing in a session without a config file.

```bash
curl -s -X POST -H "authorization: Bearer $ROSTR_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"workstation-work2","ssh_target":"alice@workstation"}' "$ROSTR_URL/v1/nodes"
bin/rostr-node enroll "$ROSTR_URL" <node id> <node token> --session work2   # node.work2.toml + node.work2.token
# set accepted_spaces and [profiles.*] in ~/.config/rostr/node.work2.toml, then:
herdr --session work2 plugin action invoke reconcile --plugin rostr
```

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
rostr principal add --type service --name dashboard --scope viewer   # prints "<principal id> <token>" once
rostr principal add --type person --name bob
rostr grant add --principal <principal id> --role viewer --space work [--expires 2027-01-01T00:00:00Z]
rostr grant add --principal <principal id> --role member --agent reviewer   # or --tag work:review, --node <id>
rostr get '/v1/grants?object=space:work'                              # who has access (owner); also agent:<id>, tag:work:review, node:<id>
rostr grant rm <grant id>                                             # takes effect at once
rostr token create --scope viewer                                     # a token for yourself, capped at viewer
```

Give the lowest role that works and an expiry for temporary access. Hand a token over through a file only
its user can read (mode 0600), never in chat or a command line. Tag grants widen whenever an operator adds
the tag, so use them only for tags reserved for access. Reports-to, links and tokens grant nothing.

## Sign in with Tailscale

Optional; tokens keep working everywhere. The server opens a second listener (`ROSTR_TAILSCALE_PORT`, bound
to the host's 127.0.0.1) where the `Tailscale-User-Login` header set by `tailscale serve` identifies the
person; the main port ignores that header.

1. Run the server with `ROSTR_TAILSCALE_PORT=8788`, then on its host: `tailscale serve --bg 8788` (never
   `tailscale funnel`).
2. The server owner links each person's login: `rostr principal tailscale <principal id> alice@example.net`
   (`none` unlinks). Only the server owner may link logins.
3. That person sets `ROSTR_URL=https://<host>.<tailnet>.ts.net` in `cli.env`, without a token, and checks
   `rostr me` (it shows the `tailscale login`). A login nobody linked gets 401 (exit 2).
