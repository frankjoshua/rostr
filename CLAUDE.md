# CLAUDE.md — rostr

Agent registry + reconciler + address book. Read `README.md` before changing anything. If
`CLAUDE.local.md` exists (gitignored), read it too: it holds the local design notes, deployment and
environment, which stay out of this repo.

## Ground rules
- API first. Every capability is a REST endpoint before any script or client
  uses it. `web/index.html` is the status page (one static page served at
  `/`, no build, read-only) and only calls the API; anything that changes
  agents goes through the API and the `rostr` CLI.
- The server is host-agnostic and channel-agnostic: it names no host (herdr,
  T3 Code) and decides by the traits a node reports for its host (`can`,
  `describes`, `durable`, `reads`); channel settings are an opaque JSON `config`
  it stores but never reads. The API and the CLI name no host either: an agent's
  place in its host is an instance.
- A host is one adapter in `node/hosts/<type>/`, listed in `node/hosts/index.js`
  and held to `node/hosts/contract.js` by its own tests. The engine (`node/*.js`)
  plans by the adapter's traits and knows no host. Only `node/hosts/herdr/` and
  `herdr-plugin/` may call herdr; only `node/hosts/t3code/` speaks to T3 Code;
  only `node/channels/` interprets channel configs. A new host adds an adapter
  (and a channel type if it has its own way to reach an agent), nothing else.
- rostr never sends prompts or carries messages, and never starts, stops or
  restarts herdr or T3 Code; in T3 Code it only reads. The node keeps agents
  attached to their configured channels (it starts and supervises the herdr-buzz
  bridge); the channel's software carries the messages. rostr sends no alerts;
  monitoring polls `/health`.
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
- On a host that keeps a record of what it ended (`durable`: T3 Code) that
  record is the witness instead: an agent ends when the host says its owner
  ended its instance (a thread settled, archived or deleted), whenever the node
  reads it, and comes back under the same id when the host shows the instance
  again. An instance the host merely stops listing, and a host that does not
  answer, decide nothing. Where the host describes its agents (`describes:
  host`) the node keeps an agent's name, kind, folder, profile and label equal
  to its instance's, and the API refuses to change them.
- An operator can enable automatic sleep for idle omp agents. Persist the
  sleep decision before ending the program; that exit is not a retirement.
  The sleep screen only forwards input someone typed into the same pane.
- A node runs agents only for spaces in its local `accepted_spaces`. Launch
  profiles, credentials and keys stay on the node.
- `shared/reconcile` and `shared/access` are pure functions with a unit test
  per rule. Keep them pure.
- Node.js, SQLite (better-sqlite3). Fewest files that work; ponytail applies.
- Test end to end in the harness (`test/harness/run`, `--shell` for a
  sandbox): a throwaway container with its own herdr, rostr server and node,
  and a fake T3 Code environment (`test/harness/bin/fake-t3`) for the T3 host.
  Never test on herdr sessions or T3 Code environments people work in, and
  never restart them to test.
- Open-source hygiene: no hostnames, addresses, people, tokens or site
  deployment details in this repo. Examples use `example.net`, `alice`,
  `workstation`; site specifics belong in `CLAUDE.local.md` or the site's own repo.

## References
- herdr: plugin docs `docs/next/website/src/content/docs/plugins.mdx`, socket
  API `socket-api.mdx` in the herdr source.
- T3 Code: `docs/user/outside-agents.md` (the MCP endpoint and its sign-in) and
  `packages/contracts/src/orchestratorMcp.ts` (the tools and their answers) in
  the t3code source; the adapter's tests hold answers of T3 Code 0.1.13.
