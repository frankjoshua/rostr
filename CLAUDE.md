# CLAUDE.md — rostr

Agent registry + reconciler + address book. Read `README.md` before changing anything. If
`CLAUDE.local.md` exists (gitignored), read it too: it holds the local design notes, deployment and
environment, which stay out of this repo.

## Ground rules
- API first. Every capability is a REST endpoint before any script or client
  uses it. `web/index.html` is the status page (one static page served at
  `/`, no build, read-only) and only calls the API; anything that changes
  agents goes through the API and the `rostr` CLI.
- The server is herdr-agnostic and channel-agnostic: channel settings are an
  opaque JSON `config` it stores but never reads. Only `node/` and `herdr-plugin/`
  may call herdr; only `node/channels/` interprets channel configs.
- rostr never sends prompts or carries messages, and never starts, stops or
  restarts herdr. The node keeps agents attached to their configured channels
  (it starts and supervises the herdr-buzz bridge); the channel's software
  carries the messages. rostr sends no alerts; monitoring polls `/health`.
- Conflicts (one agent, two panes) are reported, never resolved automatically.
  Untracked agents are registered by the node when its `[register]` is set
  (into its accepted spaces where an operator already placed an agent on it),
  and shown, never touched, when it is not.
- The client rule: the node may change what should be (configured Buzz
  channels, retiring an agent) only from a deliberate action it saw in herdr
  while herdr ran and it was watching: a bridge attached or detached by hand,
  a pane (or workspace) closed by hand, the program of an agent with
  `relaunch_on_exit` false (every agent it registered) ending. Something
  disappearing otherwise is status, never a decision: crashes, other agents
  exiting, herdr stops, kills and restarts, and anything that happened while
  the client was not watching never change what should be. Registering what
  it sees running adds agents (with `relaunch_on_exit` false); it never
  removes or changes one.
- An operator can enable automatic sleep for idle omp agents. Persist the
  sleep decision before ending the program; that exit is not a retirement.
  The sleep screen only forwards input someone typed into the same pane.
- A node runs agents only for spaces in its local `accepted_spaces`. Launch
  profiles, credentials and keys stay on the node.
- `shared/reconcile` and `shared/access` are pure functions with a unit test
  per rule. Keep them pure.
- Node.js, SQLite (better-sqlite3). Fewest files that work; ponytail applies.
- Test end to end in the harness (`test/harness/run`, `--shell` for a
  sandbox): a throwaway container with its own herdr, rostr server and node.
  Never test on herdr sessions people work in, and never restart them to test.
- Open-source hygiene: no hostnames, addresses, people, tokens or site
  deployment details in this repo. Examples use `example.net`, `alice`,
  `workstation`; site specifics belong in `CLAUDE.local.md` or the site's own repo.

## References
- herdr: plugin docs `docs/next/website/src/content/docs/plugins.mdx`, socket
  API `socket-api.mdx` in the herdr source.
