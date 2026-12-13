# Development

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
