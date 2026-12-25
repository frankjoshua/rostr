# Security model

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
channels, sessions, usage numbers and, with `[[limits]]`, the limits of the accounts signed in there (a masked email and a
hash for each, readable only by the node's owner and holders of a grant on it). Logins never leave the computer for
rostr: each tool uses its own, except Cursor's, which the node reads and sends to Cursor alone. It may change what should be only for agents on its own computer: register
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
