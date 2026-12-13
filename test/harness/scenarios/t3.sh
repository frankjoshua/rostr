#!/usr/bin/env bash
# A T3 Code node (node/hosts/t3code): rostr only reads there. A thread its owner starts in T3 is registered as an
# agent once the node may register in the space, shows what the thread does (working, asking, done), follows its
# title, and cannot be renamed or started from rostr; threads T3 keeps out of its own lists are no agents. Settled
# by its owner the agent is retired for that, reopened it is the same agent again, deleted it is retired for good.
# While T3 does not answer nothing is decided, and a sign-in taken away is replaced under the running node.
# The environment is test/harness/bin/fake-t3 showing $T3_STATE; the node is signed in with `rostr-node login`.
set -euo pipefail
. /rostr/test/harness/lib.sh

T3_URL=http://localhost:3773
T3_STATE=$TMP/t3.json
CONFIG=$HOME/.config/rostr/node.t3.toml
NODE_LOG=$TMP/t3.node.log
T3_PID='' LOOP=''

t3_start() { fake-t3 3773 "$T3_STATE" >>"$TMP/t3.log" 2>&1 & T3_PID=$!; wait_for "T3 up" 10 curl -sf "$T3_URL/.well-known/oauth-authorization-server"; }
t3_stop() { kill "$T3_PID"; wait "$T3_PID" 2>/dev/null || true; T3_PID=''; }
t3() { jq "$@" "$T3_STATE" >"$T3_STATE.new" && mv "$T3_STATE.new" "$T3_STATE"; } # <jq program>: change what T3 shows
thread() { # <thread> <fields>: change one thread, as T3 does: with the time it last changed
  t3 --arg id "$1" --arg at "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" "(.threads[] | select(.threadId==\$id)) |= (. + $2 + {updatedAt: \$at})"
}
login() { # sign the node in: the owner's browser opens the address and is sent back to the node with the approval
  : >"$TMP/login.err"
  rostr-node login --config "$CONFIG" >"$TMP/login.out" 2>"$TMP/login.err" &
  local pid=$!
  wait_for "the address to approve at" 10 grep -q "$T3_URL/oauth/mcp/authorize" "$TMP/login.err"
  curl -sSfL "$(grep -o "$T3_URL/oauth/mcp/authorize[^ ]*" "$TMP/login.err")" | grep -q 'rostr is signed in' || fail "the approval did not reach the node"
  wait "$pid" || fail "rostr-node login failed: $(cat "$TMP/login.err")"
}
agent_of() { api GET /v1/agents | jq -r --arg s "$1" --arg n "$NODE_ID" '.agents[] | select(.node_id==$n and .session_id==$s) | .id'; } # <thread>
registered() { [ -n "$(agent_of "$1")" ]; }                                # <thread>: an agent is its
untracked() { api GET /v1/nodes | jq -c --arg n "$NODE_ID" '[.nodes[] | select(.id==$n) | .untracked[] | .instance_id]'; }
node_host() { api GET /v1/nodes | jq -r --arg n "$NODE_ID" '.nodes[] | select(.id==$n) | (.host | tojson) + " " + .state'; }
channel() { api GET "/v1/agents/$1/contact?type=t3-thread" | jq -c '.channels[] | select(.type=="t3-thread")'; } # <agent>
channel_label() { channel "$1" | jq -r '.label + " " + .state'; }             # <agent>
kind_profile() { api GET "/v1/agents/$1" | jq -r '.agent | .kind + " " + .profile'; } # <agent>
refused() { # <code> <method> <path> <json>: the API answers 409 with that code
  local out; out=$(curl -sS -o "$TMP/refused" -w '%{http_code}' -X "$2" "$URL$3" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' --data "$4")
  [ "$out" = 409 ] && [ "$(jq -r .error "$TMP/refused")" = "$1" ] || fail "$2 $3: wanted 409 $1, got $out $(cat "$TMP/refused")"
}
failed_passes() { grep -c 'pass ([a-z ]*) failed' "$NODE_LOG" || true; }

say "setup: a T3 Code environment with one thread at work, a rostr server, a node enrolled for it and signed in"
cat >"$T3_STATE" <<JSON
{ "environmentId": "env-harness", "version": "0.1.13",
  "projects": [{ "id": "p-app", "title": "app", "workspaceRoot": "$HOME/app" }],
  "providers": [{ "providerInstanceId": "codex", "driverKind": "codex" }, { "providerInstanceId": "claude_work", "driverKind": "claudeAgent" }],
  "threads": [{ "threadId": "t-build", "projectId": "p-app", "title": "New thread", "status": "running", "link": "https://t3.example.net/threads/env-harness/t-build",
    "providerInstanceId": "codex", "model": "gpt-example", "worktreePath": "$HOME/.t3/worktrees/app/build", "branch": "t3code/build" }] }
JSON
t3_start
server_init
node=$(api POST /v1/nodes '{"name":"t3"}')
NODE_ID=$(jq -r .id <<<"$node")
jq -r .token <<<"$node" | rostr-node enroll "$URL" "$NODE_ID" --host t3code --config "$CONFIG" >"$TMP/enroll.out"
grep -q "then sign the node in to its host with \`rostr-node login --config $CONFIG\`" "$TMP/enroll.out" || fail "enroll does not say to sign in: $(cat "$TMP/enroll.out")"
grep -q '^url = "http://localhost:3773"' "$CONFIG" || fail "enroll wrote no [host] url: $(cat "$CONFIG")"
sed -i 's/^accepted_spaces = \[\]/accepted_spaces = ["personal"]/' "$CONFIG"
printf '\n[register]\nspace = "personal"\n' >>"$CONFIG"
rostr-node run --config "$CONFIG" >"$TMP/unsigned.out" 2>&1 && fail "the node started without a sign-in"
grep -q "not signed in to $T3_URL: run \`rostr-node login --config $CONFIG\`" "$TMP/unsigned.out" || fail "no hint to sign in: $(cat "$TMP/unsigned.out")"
login
[ "$(stat -c %a "$HOME/.config/rostr/node.t3.host.json")" = 600 ] || fail "the sign-in is not private"
[ "$(jq -r '.scope + " " + .environment_id' "$HOME/.config/rostr/node.t3.host.json")" = "orchestration:read env-harness" ] || fail "sign-in: $(jq -c 'del(.access_token)' "$HOME/.config/rostr/node.t3.host.json")"
rostr-node run --config "$CONFIG" >>"$NODE_LOG" 2>&1 &
LOOP=$!
wait_eq "the node online as a T3 Code host" 30 '{"type":"t3code","id":"env-harness","can":[],"describes":"host","durable":true,"reads":["model"]} online' node_host

say "1. the thread is shown, and becomes an agent once the node may register in the space"
wait_eq "the thread untracked" 30 '["t-build"]' untracked
settle
[ -z "$(agent_of t-build)" ] || fail "an agent was registered where nobody agreed to it"
api POST /v1/grants "{\"role\":\"operator\",\"subject_type\":\"principal\",\"subject\":{\"principal\":\"$NODE_ID\"},\"object_type\":\"space\",\"object\":{\"space\":\"personal\"}}" >/dev/null
wait_for "the thread registered" 30 registered t-build
A=$(agent_of t-build)
api GET "/v1/agents/$A" | jq -e --arg cwd "$HOME/.t3/worktrees/app/build" '.agent | .name=="New thread" and .kind=="codex" and .profile=="codex" and .cwd==$cwd
  and .workspace_label=="app" and .space_slug=="personal" and .relaunch_on_exit==false and .status=="working" and .links.web=="https://t3.example.net/threads/env-harness/t-build"
  and .inference.model.id=="gpt-example" and ([.tokens[] | .name + "=" + .text] == ["branch=t3code/build","mode=full-access"])' >/dev/null \
  || fail "agent: $(api GET "/v1/agents/$A" | jq -c .agent)"
events "$A" | jq -e 'any(.events[]; .type=="adopted" and .data.reason=="seen" and .data.by=="node" and .data.instance_id=="t-build")' >/dev/null || fail "no adopted event by the node"
# bound as it was registered: its first status is in the log with the registration, for whoever follows status there
[ "$(events "$A" | jq -c '[.events[] | select(.type=="status_changed") | .data][0]')" = '{"old":"missing","new":"working","instance_id":"t-build"}' ] \
  || fail "first status: $(events "$A" | jq -c '[.events[] | select(.type=="status_changed") | .data]')"
wait_eq "its thread as its channel" 30 'New thread ok' channel_label "$A"
channel "$A" | jq -e '.config=={"environment_id":"env-harness","url":"http://localhost:3773","thread_id":"t-build"} and .display.commands.read==["t3","thread","show","t-build"]' >/dev/null \
  || fail "channel: $(channel "$A")"
[ "$(untracked)" = '[]' ] || fail "still untracked: $(untracked)"

say "2. it asks its owner something, then finishes its turn; snoozed, it waits for no one"
thread t-build '{status: "waiting", pendingRequestCount: 1}'
wait_eq "blocked while a request waits" 30 blocked agent_field "$A" status
thread t-build '{status: "completed", pendingRequestCount: 0}'
wait_eq "done" 30 done agent_field "$A" status
thread t-build '{snoozed: true, snoozedUntil: "2031-01-01T00:00:00.000Z"}'
wait_eq "idle while its owner has put it off" 30 idle agent_field "$A" status
thread t-build '{snoozed: false, snoozedUntil: null}'
wait_eq "done again" 30 done agent_field "$A" status

say "3. T3 names the thread: the agent follows; rostr renames nothing there and starts nothing there"
thread t-build '{title: "Fix the flaky build", providerInstanceId: "claude_work", model: "claude-example"}'
wait_eq "the agent under the thread's title" 30 'Fix the flaky build' agent_field "$A" name
wait_eq "its kind and profile those of the thread's provider" 30 'claude claude_work' kind_profile "$A"
events "$A" | jq -e 'any(.events[]; .type=="agent_changed" and .data.by=="node" and .data.changes.name.new=="Fix the flaky build")' >/dev/null || fail "no agent_changed by the node"
wait_eq "the channel under the new title" 30 'Fix the flaky build ok' channel_label "$A"
refused conflict PATCH "/v1/agents/$A" '{"name":"mine"}'
refused host_cannot_launch POST /v1/agents "{\"space\":\"personal\",\"name\":\"new\",\"kind\":\"codex\",\"node\":\"$NODE_ID\",\"profile\":\"codex\",\"cwd\":\"$HOME/app\"}"
api PATCH "/v1/agents/$A" '{"notes":"watch this one"}' >/dev/null   # what rostr keeps of an agent is still rostr's
[ "$(agent_field "$A" name)" = 'Fix the flaky build' ] || fail "renamed through the API"

say "4. a subagent's thread and a workflow step are no agents; a second thread is"
t3 --arg home "$HOME" '.threads += [
  {threadId: "t-sub", projectId: "p-app", title: "Look it up", parentThreadId: "t-build", relationshipToParent: "subagent", createdBy: "agent", creationSource: "provider"},
  {threadId: "t-step", projectId: "p-app", title: "Review code: review", createdBy: "system", creationSource: "server"},
  {threadId: "t-docs", projectId: "p-app", title: "Write the guide", status: "idle"}]'
wait_for "the second thread registered" 30 registered t-docs
B=$(agent_of t-docs)
[ "$(agent_field "$B" cwd)" = "$HOME/app" ] || fail "a thread without a worktree is not in its project's folder: $(agent_field "$B" cwd)"
settle
[ -z "$(agent_of t-sub)$(agent_of t-step)" ] && [ "$(untracked)" = '[]' ] || fail "threads T3 lists nowhere became agents: $(untracked)"

say "5. its owner settles the thread: the agent is retired for that"
thread t-build '{settled: true, settledAt: $at}'
wait_eq "retired" 30 retired agent_field "$A" status
events "$A" | jq -e 'any(.events[]; .type=="agent_retired" and .data=={"by":"node","cause":"owner","reason":"settled","instance_id":"t-build"})' >/dev/null \
  || fail "agent_retired: $(events "$A" | jq -c '[.events[] | select(.type=="agent_retired") | .data]')"
[ "$(agent_field "$B" status)" = idle ] || fail "the other thread's agent: $(agent_field "$B" status)"

say "6. reopened in T3: the same agent again"
thread t-build '{settled: false, settledAt: null, status: "running"}'
wait_eq "the same agent, at work" 30 working agent_field "$A" status
[ "$(agent_of t-build)" = "$A" ] || fail "another agent for the reopened thread: $(agent_of t-build)"
events "$A" | jq -e 'any(.events[]; .type=="agent_restored" and .data.by=="node" and .data.instance_id=="t-build")' >/dev/null || fail "no agent_restored"
events "$A" | jq -e '(.events | map(.type) | index("agent_restored")) as $i | .events[$i + 1] | .type=="status_changed" and .data=={"old":"missing","new":"working","instance_id":"t-build"}' >/dev/null \
  || fail "no first status after the restore: $(events "$A" | jq -c '[.events[] | select(.type=="status_changed" or .type=="agent_restored") | [.type, .data.old, .data.new]]')"
[ "$(agent_field "$A" notes)" = 'watch this one' ] || fail "the restored agent lost what rostr kept of it"

say "7. T3 stops: nothing is decided, and the node says so once; started again, it carries on"
t3_stop
wait_for "a failed pass" 30 grep -q "failed: $T3_URL/mcp does not answer" "$NODE_LOG"
settle
before=$(failed_passes)
settle; settle
[ "$(failed_passes)" = "$before" ] || fail "a failure that lasts is logged every pass: $before, then $(failed_passes)"
[ "$(agent_field "$A" status) $(agent_field "$B" status)" = 'working idle' ] || fail "agents changed while T3 was away: $(agent_field "$A" status) $(agent_field "$B" status)"
t3_start
wait_for "passes working again" 30 grep -q 'passes work again' "$NODE_LOG"

say "8. the sign-in is taken away in T3: the node says how to sign in, and a pairing code renews it without a browser"
: >"$T3_STATE.tokens"
wait_for "the refusal with the way out" 30 grep -q "refuses this sign-in: run \`rostr-node login --config $CONFIG\`" "$NODE_LOG"
t3 '.pairingCode = "READ-Q8RZ3NWD5KTC"'
jq -er .pairingCode "$T3_STATE" | rostr-node login --pairing-code-stdin --config "$CONFIG"
thread t-docs '{status: "running"}'
wait_eq "the node reading again" 30 working agent_field "$B" status
kill -0 "$LOOP" || fail "the node did not keep running"

say "9. a thread deleted in T3 is retired for that, and nothing brings it back"
thread t-docs '{deleted: true}'
wait_eq "retired" 30 retired agent_field "$B" status
events "$B" | jq -e 'any(.events[]; .type=="agent_retired" and .data.cause=="owner" and .data.reason=="deleted")' >/dev/null || fail "agent_retired: $(events "$B" | jq -c '[.events[] | select(.type=="agent_retired") | .data]')"
[ "$(agent_field "$A" status)" = working ] || fail "the first agent: $(agent_field "$A" status)"

say "10. a person retires the agent in rostr: the thread stays in T3, and is not registered again while it stays open"
api POST "/v1/agents/$A/retire" >/dev/null
settle; settle
[ -z "$(agent_of t-build)" ] || fail "the thread was registered again after its agent was retired by hand"
jq -e '.threads[] | select(.threadId=="t-build") | .settled==false' "$T3_STATE" >/dev/null || fail "rostr changed the thread"

echo "PASS: T3 Code node"
