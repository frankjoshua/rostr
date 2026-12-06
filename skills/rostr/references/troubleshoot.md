# rostr troubleshooting

Restarting herdr does not fix rostr and interrupts every agent's running turn. Experiments belong in a named
test session, not one people work in. Restarting the client (`rostr-node`) is safe: it only reconciles.

## Where the client keeps its files

One client loop runs per herdr session that has a node config. Its state directory:

| herdr session | config | state directory |
|---|---|---|
| default | `~/.config/rostr/node.toml`, `node.token` | `~/.local/state/herdr/plugins/rostr/` |
| named, e.g. `work2` | `~/.config/rostr/node.work2.toml`, `node.work2.token` | `~/.local/state/herdr/plugins/rostr/sessions/work2/` |

(`$XDG_STATE_HOME` replaces `~/.local/state` when set.) In it:

- `loop.log`: what the loop did (`connected to …`, passes, launches, errors). Read it first. An older part
  is in `loop.log.1` (set aside when a loop starts and the log is over 5 MiB).
- `loop.pid`: `{pid, config, started, since}` of the running loop; `loop.lock` holds the SQLite process lock that prevents two starters from taking over a stale pidfile together.
- `desired.json` (what the server wants here), `bindings.json` (agent → pane), `backoff.json` (launch
  retries, 20 s holds and the pane of a launch herdr never detected), `report.json` (results not yet sent),
  `usage.json` (read positions in session files).
- `ended.json`: hand closes and ended programs waiting for the server to confirm the retire;
  `released.json`, `removed-paths.json`, `attachments.json`, `turned-off.json`.

Do not edit these files while the loop runs.

## Force a pass

```bash
herdr plugin action invoke reconcile --plugin rostr                    # default session
herdr --session work2 plugin action invoke reconcile --plugin rostr    # a named session
```

It asks the running loop for a pass now, or starts the loop if none runs. It touches no other session.

## Restart only the client loop

After updating the rostr code, or after editing `node.toml` (the loop reads it at start):

```bash
kill "$(jq -r .pid ~/.local/state/herdr/plugins/rostr/loop.pid)"
herdr plugin action invoke reconcile --plugin rostr                    # starts it again
```

For a named session use `…/sessions/<session>/loop.pid` and `herdr --session <session> plugin action invoke
reconcile --plugin rostr`. Agents keep running meanwhile; a restarted client never reads anything that
happened while it was down as a decision. `bin/rostr-node run [--session <name>]` runs a loop in the
foreground for debugging, and refuses when one already runs.
Concurrent starters allow up to one second for SQLite's short-lived opening locks; a client already holding
the session's lock still prevents a second loop from starting.

## `/health`

`rostr get /health` answers `{status, issues: [{reason, node, agent, …}]}`:

| reason | meaning | what to look at |
|---|---|---|
| `missing` | an enabled agent without a pane for > 5 min | its events: `launch_failed` and the `error` |
| `conflict` | one agent in two panes | `rostr get /v1/nodes/<id>` → `conflicts`; tell the user, do not close panes |
| `node_stale` | a node disconnected or silent for 90 s | that computer's `loop.log`; is its loop running? |
| `node_offline` | a node silent for 10 min with enabled agents (`critical`) | the computer, its herdr, its loop |
| `launch_refused` | the computer does not accept the agent's space, has no such profile, or does not know its kind (`reason` in the event: `space_not_accepted`, `unknown_profile`, `unknown_kind`) | `accepted_spaces` and `[profiles.*]` in its `node.toml`; an older client for a new kind |
| `channel_not_attached` | a configured channel of a running agent not attached for > 5 min, or failed | `detail_reason`; Buzz below |

A node with `may_sleep = true` (a laptop) is not counted stale or offline, nor its agents missing, while it
is away.

## `launch_failed`

`rostr get '/v1/events?agent=X&order=desc&limit=50'` (newest first) shows `launch_failed` with `data.error` and `data.retry_at`.
The client retries with backoff: 30 s, doubling up to 10 min, kept across loop restarts in `backoff.json`;
a forced pass does not skip the wait. Usual causes: a profile name not in this computer's `node.toml`, a
folder that does not exist, the agent not detected by herdr within 90 s (is herdr's integration for that
kind installed? does the agent's `kind` match the program its profile starts?). A program herdr never detected
stays in its pane and is not started a second time while that pane is busy: quit it or close the pane. Fix
the cause; the next attempt at `retry_at` picks it up.

## Expiration cleanup

`rostr agent show <ref>` shows `expires`; JSON exposes `expires_at`. No date means no expiry.
At the date, the node closes the verified agent pane and reports successful cleanup; `agent_retired` has
`data.reason: "expired"`. Its history remains. Working status does not extend the deadline.

If cleanup is delayed, check the computer's clock, the node's `loop.log` and the agent's recent events.
The computer and herdr must be running; a stopped client cannot close panes. A restarted client honors
expired dates in its cache without relaunching those agents. Failed closes retry; ambiguous identities and
conflicts never justify closing an unrelated pane. Update old clients before relying on expiration.

## A T3 Code node

Its client is no herdr plugin: it runs as its own service (`rostr-node run --config <file>`), logs where that
service logs (`journalctl --user -u <unit>`), and keeps its state in `~/.local/state/rostr/<node id>/`. Restart
it with the service (`systemctl --user restart <unit>`); that is safe, it only reads.

| the log says | meaning |
|---|---|
| `not signed in to …: run rostr-node login …` (it exits) | no sign-in beside the config yet |
| `pass (…) failed: … does not answer` | T3 Code is not running or `[host] url` is wrong; the node shows `stale`, then `offline`, and retires nothing |
| `… refuses this sign-in: run rostr-node login …` | the sign-in was revoked in T3, or the environment was set up anew |
| `the sign-in to … ran out on …` / `runs out on …` | T3's 30 days are over, or nearly: its owner signs in again (`rostr-node login`) |
| `passes work again` | the failure before it is over |

A failure that lasts is logged once, then every 10 minutes. Threads that are missing as agents: is `[register]`
set, does the node hold `operator` on its space (`rostr get /v1/nodes/<id>` lists them as `untracked` when
not), is the thread settled, a subagent's or a workflow step (those are no agents)?

## Buzz channels

The client runs herdr-buzz's bridge on the agent's pane (`[channels.buzz] bridge` in `node.toml`) and reads
its state only through `bridge status <pane>`. To see what it sees:

```bash
env HERDR_PLUGIN_STATE_DIR="$HOME/.local/state/herdr/plugins/herdr-buzz" <bridge> status <pane id>
```

Line 1 is `attached`, `died` (the bridge process is gone after a crash, kill or restart: never read as a
decision, the client attaches it again) or `detached` (never attached, or detached on purpose), then
`agent:`, `channel:` and `log:` lines. A `failed` channel's `reason` names the cause (e.g. `bridge died on
start (log: …)`, or the identity file `~/.config/buzz-acp/agents/<identity>.env` missing or not pinned to a
channel). A bridge attached or detached by hand on an agent's pane while the client watches adds or removes
that agent's Buzz channel.
