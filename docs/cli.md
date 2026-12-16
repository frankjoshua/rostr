# CLI

`bin/rostr` is a thin client of the REST API: `me`, `get`, `contact`, `agents`, `usage`, `schedules`, `sleep-after`,
`agent show|add|edit|retire|wake|rebind`, `schedule show|add|edit|rm`, `adopt`, `channel add|rm`, `space add`,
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
`rostr agent rebind <ref> --node <id> --instance <instance id> [--profile <p>] [--name <n>] [--takeover]` moves an
existing agent onto an observed instance on any host (keeping its id, reports-to, tags, notes, artifacts, grants and
history); `--takeover` retires another live agent bound to that instance and transfers its observed contact channels.
For automated moves, use `--takeover-registered` instead to replace only a temporary auto-registration in the same
space. `--expect-cwd /absolute/path` requires a recently observed live instance in that folder. `--relaunch`
makes the agent persistent as part of the move, so settling a thread will not retire it.
`rostr schedules` lists inventory; `rostr schedule show <id>` shows one record. `schedule add|edit --config '<json object>'`
registers or updates rostr's record only, not a cron entry or timer, and `schedule rm <id>` removes only that
record. See [Schedules](api.md#schedules).
`rostr space add <slug> --name <name>` creates a space (server owner only).
`rostr node add --name <name> [--ssh-target <target>]` enrols a computer and prints `<node id> <node token>`, once (see
[step 2](../README.md#2-add-rostr-to-each-computers-herdr)). `rostr principal add` prints `<principal id> <token id> <token>`
and `rostr token create` prints `<token id> <token>`, once; `rostr token rm <token id>` revokes a token.
Without `--json` the output is text for people: control characters in names, notes and other API strings are
shown as `\xNN`, never sent to the terminal. With `--json` every command prints the API's answer unchanged;
those whose answer has no body (`… rm`, `principal tailscale <id> none`) print
`{"removed"|"revoked"|"unlinked": "<id>"}`.
`bin/rostr --help` lists the options. Exit codes: 0 ok, 1 not found / conflict / error, 2 forbidden,
64 usage (also: no `ROSTR_URL` in the environment or `cli.env`).
