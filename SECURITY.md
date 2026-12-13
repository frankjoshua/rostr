# Security

## Report a vulnerability privately

Use **Report a vulnerability** on the repository’s [Security tab](https://github.com/frankjoshua/rostr/security). If that option is unavailable, ask the maintainer for a private reporting channel without posting details. Do not put vulnerabilities, live tokens or unredacted logs in an issue or pull request.

Include the affected version or commit, what access the caller had, what you expected and what happened. Use made-up data from an isolated registry.

## What rostr handles

- The server stores agent names, folders, status, contact details and access grants. The status page reads these through the same API as the CLI. Report cases where a caller can see or change more than their grants allow.
- A bearer token is a password. Protect node token files and the node’s read-only T3 Code sign-in. Launch commands and channel secrets belong on the node, not in a report.
- Use TLS for remote connections. The optional Tailscale identity listener must be reachable only through `tailscale serve` on the server’s host. `/health` and `/metrics` do not require a login; restrict them at the proxy.

The [security model](docs/security.md) describes these boundaries, what display text other viewers can read and what rostr does not store.
