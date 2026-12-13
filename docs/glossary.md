# Glossary

| term | meaning |
|---|---|
| **agent** | A long-running coding agent (Claude Code, Codex, Pi, omp) that rostr knows should exist: its kind, folder, computer, launch profile, space. |
| **kind** | Which program the agent is: `claude`, `codex`, `pi` or `omp`, the ones rostr can start again; a host rostr starts nothing in may report any other. |
| **node** | A computer as rostr sees it — more exactly one host on a computer (a herdr session, a T3 Code environment), with the client that runs for it. |
| **host** | The system a node's agents run in: herdr, where rostr launches and names them, or T3 Code, where it reads them. See [Hosts](overview.md#hosts). |
| **client**, `rostr-node` | The program on each computer that makes its host match what should run where it can, and reports back. Started by the herdr plugin; for T3 Code, by a service of yours. |
| **herdr session** | One herdr server on a computer (`default`, or a named one like `work2`). Each has its own rostr node. |
| **space** | A group of agents with its own access, e.g. `personal`, `work`. Every agent is in exactly one. |
| **principal** | Anyone or anything that calls the API: a person, a service, an agent or a node. |
| **credential**, **token** | How a principal proves who it is: a bearer token, or a linked Tailscale login on the Tailscale listener. |
| **Tailscale listener**, **Tailscale login** | The optional second port (`ROSTR_TAILSCALE_PORT`) behind `tailscale serve` on the server's host, where the `Tailscale-User-Login` header identifies a person; a login is a Tailscale user name (e.g. `bob@example.net`) that the server owner linked to one person. |
| **grant** | One permission: a principal (or a claim) gets a role on a space, agent, tag or node. |
| **role** | `viewer` < `member` < `operator` < `owner`; each adds a verb (see, contact, manage, admin). |
| **scope** | A cap on one token, below what its principal's grants allow. |
| **claim**, **join rules** | A fact about a login (e.g. its Tailscale domain); a space's join rules say which claims may be granted on it. |
| **profile** | A named way to launch an agent on one computer (`argv`, `env`), defined in that computer's `node.toml`. Only its name leaves the computer. |
| **desired state** | The agents that should run on a node, pushed from the server to the client. |
| **instance**, **observed** | What the client actually sees in its host: herdr panes with agents, T3 Code threads, their status and session. |
| **binding** | Which instance (herdr pane, T3 Code thread) an agent currently lives in. |
| **untracked** | An agent running in a host that rostr has no record of. With `[register]` the client registers it; without, it is shown and left alone. |
| **conflict** | One agent apparently running in two panes. Reported, never resolved for you. |
| **adopt** | Register an agent that is already running in an instance, instead of launching a new one. |
| **thread**, **settle** | T3 Code's unit of work with one agent, and what its owner does when it is finished. An unsettled thread is an agent; settling it retires the agent, reopening it restores the same one. |
| **register** | What the client does with `[register]`: adopt an untracked agent it sees, by itself, as an agent on its computer, retired when its program ends. |
| **hand close** | A pane or workspace you close in herdr while it runs and the client watches; retires the agent in it. A crash, an exit or a herdr restart is not one. |
| **relaunch on exit** | An agent's `relaunch_on_exit`: true, its program ending brings it back; false (registered agents), ending it while the client watches retires it. herdr restarts bring both back. |
| **retire** | Remove an agent from what should run; rostr leaves its pane alone and keeps its history. |
| **channel** | A way to reach an agent. `herdr-pane` and `t3-thread` are observed; `buzz` is configured (a bridge the client runs). Its `label` says where in one line. |
| **contact** | The address-book answer for an agent: its channels and ready-made commands. |
| **reports to** | The one agent or person an agent works for. Describes only; grants nothing. |
| **worker** | An agent the client registered in a herdr worktree that belongs to another agent; it reports to that agent. |
| **tag** | A free-form label on an agent, for filtering — and for tag grants, if you make any. |
| **accepted spaces** | The spaces a computer agrees to run agents for (`node.toml`); final, whatever the server says. |
| **report** | What the client sends the server after each pass: instances, sessions, results, usage, changes it saw. |
| **event** | One line in the append-only log of what happened (`launched`, `grant_issued`, …). |
| **usage role** | Where tokens were spent: `main` (the agent), `advisor`, `subagent` (omp's in-process helpers), `helper`. |
