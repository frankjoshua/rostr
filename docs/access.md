# Access and grants

Everything that calls the API is a **principal**: a person, a service (a script, a dashboard), an agent
or a node. A principal can do nothing until a **grant** gives it a **role** on an **object**:

| role | adds | lets you |
|---|---|---|
| `viewer` | `see` | list agents: status, folder, profile name, session, notes, tags, reports-to, links, channel types, labels and states (not their settings); read events and usage; a space grant also reads its schedule inventory |
| `member` | `contact` | read an agent's channels and the commands to reach it |
| `operator` | `manage` | add, adopt, edit, enable/disable, retire agents; add or remove channels; a space grant also registers, edits or removes schedule records (not native scheduler configuration) |
| `owner` | `admin` | issue and revoke grants on the object; owners of a **space** also create people, services and service tokens (only the server owner links Tailscale logins) |

The object is a **space** (its agents and schedule inventory), one **agent**, a **tag** in a space (every agent in that
space carrying the tag) or a **node** (every agent placed on that computer). Agent/tag/node grants do not cover schedules. Roles add up across
grants; there are no deny rules. Grants can expire. The server's first owner (from `init`) owns every
space it creates; only that owner creates spaces (`rostr space add <slug> --name <name>`).

**Give a service read access to one space** (for example a dashboard):

```bash
rostr principal add --type service --name dashboard --scope viewer   # prints its id, its first token's id and the token, once
rostr grant add --principal <principal id> --role viewer --space work [--expires 2027-01-01T00:00:00Z]
```

Hand the token to the service out of band (an env file it alone can read). Use the same pattern for a
script that must reach agents (`--role member`) or change them (`--role operator`). Narrower objects
work the same way: `--agent reviewer` (a name or id), `--tag work:review`, `--node <node id>`.

**A person**: `rostr principal add --type person --name bob` and grant as above. To let bob sign in with his
Tailscale identity instead of a token (on the Tailscale listener, see
[Sign in with Tailscale](../README.md#sign-in-with-tailscale-optional)), the **server owner** links his login:
`rostr principal tailscale <bob's principal id> bob@example.net` (`PUT /v1/principals/:id/tailscale`;
`none` unlinks it, `DELETE`). A login identifies one person and a person has one login; linking a login
someone else has is a conflict (409), linking another replaces the old one. Only the server owner may link or
unlink a login, for anyone including themselves, and only the server owner may pass `tailscale_login` when
creating a person: a linked login acts as that person, so a space owner who could link logins could link
their own to someone with more power. `GET /v1/me` shows a principal's `tailscale_login`. To admit
everyone with a given Tailscale login domain instead of granting each person, the space's `join_rules`
must allow it (e.g. `{"tailscale": {"domain": ["example.net"]}}`, set when the space is created); then
`rostr grant add --claim tailscale:domain=example.net --role viewer --space work`. The claim counts for
linked logins only: a Tailscale login nobody linked gets 401.

**Check and revoke.** A principal sees its own grants with `GET /v1/me`. An object's owner lists its grants
with `GET /v1/grants?object=space:work` (also `agent:<agent id>`, `tag:<space>:<tag>`, `node:<id>`) and removes
one with `rostr grant rm <grant id>`; the effect is immediate. A token is revoked with `rostr token rm <token id>`
(`DELETE /v1/tokens/<id>`; the id is printed when the token is made, and `rostr me --json` lists the ids of your
own). Every issue and revoke is in the event log (`grant_issued`, `grant_revoked`, `credential_added`,
`credential_revoked`).

**Tokens and scope.** `rostr token create [--principal <id>] [--scope viewer|member|operator|owner]` makes
a token for yourself, for a service (space owners) or for one of your nodes. A token's **scope** caps it
below the principal's grants: an owner can carry a `viewer`-scoped token in a dashboard, and a scoped
token can only create tokens of its scope or lower. The scope also caps what the principal owns; see
[Security model](security.md).
