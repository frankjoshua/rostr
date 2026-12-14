# Contributing to rostr

Use a test registry, not one that manages someone’s agents. Do not run tests against a herdr session or a T3 Code environment people use.

## Set up and test

Install Node.js 22.13 or newer. For the end-to-end tests, also install Docker and [herdr](https://github.com/herdrdev/herdr) 0.8.2 or newer on your `PATH`. Fork the repository, then from your clone:

```bash
git clone https://github.com/<you>/rostr.git rostr && cd rostr
npm ci
npm test                 # unit and API tests
test/harness/run         # end-to-end tests in isolated containers
```

Each container has its own registry, agents and host. The T3 Code tests use a stand-in server; they do not need a T3 Code account. Use `test/harness/run --shell` to try a change by hand. See the [development guide](docs/development.md) for individual scenarios and the directory layout. Run both test commands before you open a pull request.

## What belongs where

- Start with the [API contract](openapi.yaml). The CLI and the read-only status page use the API. Neither the API nor the server should need to know a host’s name.
- Put host-specific behavior in `node/hosts/` and channel settings in `node/channels/`. Keep access and reconciliation rules in `shared/` pure, with a test per rule.
- Report conflicts rather than guessing which agent to keep. rostr never sends prompts. The T3 Code adapter only reads.
- Use made-up people, computers and addresses in examples, logs and screenshots: `alice`, `workstation`, `example.net`. Leave out real tokens, conversations and site configuration.

Open the pull request from a branch of your fork. Say what changes for a user, how you checked it and which tests cover it. [CLAUDE.md](CLAUDE.md) has the project rules. For a security problem, use [the private reporting instructions](SECURITY.md), not a public issue.
