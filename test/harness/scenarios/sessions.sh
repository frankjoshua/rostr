#!/usr/bin/env bash
# Several herdr sessions on one computer: the default session and a named one (work2) each have their own rostr
# node (node.toml / node.work2.toml, one state dir each), both started by herdr's startup hook; a third session
# (bare) has no node and rostr leaves it alone. Each loop runs only its own session's agents, the reconcile action
# of one session touches only that session's loop, and a kill of work2's herdr brings its agent back while the
# default session's agent and loop are untouched. node.work2.toml's may_sleep reaches only node 2.
set -euo pipefail
. /rostr/test/harness/lib.sh

S2=work2
STATE2=$STATE/sessions/$S2
h2() { herdr --session "$S2" "$@"; }
herdr2_start() { # the herdr binary itself in the background (not h2), so H2_PID is the server's pid
  herdr --session "$S2" server </dev/null >>"$TMP/herdr2.log" 2>&1 &
  H2_PID=$!
  wait_for "herdr $S2 up" 30 h2 workspace list
}
loop2_pid() { jq -r .pid "$STATE2/loop.pid" 2>/dev/null || true; }
loop2_running() { local p; p=$(loop2_pid); [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
alive() { kill -0 "$1" 2>/dev/null; }
node_state() { api GET "/v1/nodes/$1" | jq -r .node.state; }
herdr_events() { events "$1" | jq '[.events[] | select(.type=="launched" or .type=="resumed")] | length'; } # <agent>: launches
pane_display() { api GET "/v1/agents/$1/contact?type=herdr-pane" | jq -c '.channels[0].display | {text, prompt: .commands.prompt}'; }

say "setup: node 1 for the default session (space personal), node 2 for session $S2 (space other)"
setup personal
TOKEN1=$(cat "$HOME/.config/rostr/node.token"); CONFIG1=$(cat "$HOME/.config/rostr/node.toml")
N2=$(api POST /v1/nodes '{"name":"harness-work2"}')
NODE2=$(jq -r .id <<<"$N2")
node "$ROOT/bin/rostr-node" enroll "$URL" "$NODE2" "$(jq -r .token <<<"$N2")" --session "$S2" >/dev/null
CFG2=$HOME/.config/rostr/node.$S2.toml
[ "$(sed -n '/^\[host\]/,/^$/p' "$CFG2" | grep -cx -e 'type = "herdr"' -e "session = \"$S2\"")" = 2 ] || fail "enroll --session wrote no [host] for herdr session $S2: $(cat "$CFG2")"
[ "$(cat "$HOME/.config/rostr/node.$S2.token")" = "$(jq -r .token <<<"$N2")" ] || fail "node 2 token not in node.$S2.token"
[ "$(cat "$HOME/.config/rostr/node.token")" = "$TOKEN1" ] && [ "$(cat "$HOME/.config/rostr/node.toml")" = "$CONFIG1" ] \
  || fail "enroll --session changed the default node's files"
sed -i 's/^accepted_spaces = .*/accepted_spaces = ["other"]\nmay_sleep = true/' "$CFG2"   # node 2 is a laptop
printf '\n[profiles.omp]\nargv = ["omp"]\n' >>"$CFG2"
A1=$(agent main omp omp "$TMP/agents/main")
mkdir -p "$TMP/agents/w2"
A2=$(api POST /v1/agents "{\"space\":\"other\",\"name\":\"w2\",\"kind\":\"omp\",\"node\":\"$NODE2\",\"profile\":\"omp\",\"cwd\":\"$TMP/agents/w2\"}" | jq -r .agent.id)
herdr_start
herdr2_start
herdr --session bare server </dev/null >>"$TMP/herdr3.log" 2>&1 &
wait_for "herdr bare up" 30 herdr --session bare workspace list
wait_for "main running in the default session" 30 herdr agent get main
wait_for "w2 running in session $S2" 30 h2 agent get w2

say "1. each loop runs only its own session's agents"
herdr agent get w2 >/dev/null 2>&1 && fail "w2 launched in the default session"
h2 agent get main >/dev/null 2>&1 && fail "main launched in session $S2"
[ "$(herdr --session bare agent list | jq '.result.agents | length')" = 0 ] || fail "agents launched in session bare"
wait_eq "node 1 online" 30 online node_state "$NODE_ID"
wait_eq "node 2 online" 30 online node_state "$NODE2"
[ "$(api GET "/v1/nodes/$NODE2" | jq .node.may_sleep)/$(api GET "/v1/nodes/$NODE_ID" | jq .node.may_sleep)" = true/false ] \
  || fail "may_sleep: node 2 $(api GET "/v1/nodes/$NODE2" | jq .node.may_sleep), node 1 $(api GET "/v1/nodes/$NODE_ID" | jq .node.may_sleep)"
wait_eq "w2's pane on node 2" 30 "$(h2 agent get w2 | jq -r .result.agent.pane_id)" contact_pane "$A2"
wait_eq "main's pane on node 1" 30 "$(pane_of main)" contact_pane "$A1"
pane_display "$A2" | jq -e --arg s "$S2" '(.text | endswith("(session \($s))")) and .prompt[0:3] == ["herdr", "--session", $s]' >/dev/null \
  || fail "w2 display: $(pane_display "$A2")"
pane_display "$A1" | jq -e '(.text | contains("session") | not) and .prompt[1] == "agent"' >/dev/null || fail "main display: $(pane_display "$A1")"

say "2. each loop writes its own state dir; session bare has none"
P1=$(loop_pid); P2=$(loop2_pid)
alive "$P1" && alive "$P2" && [ "$P1" != "$P2" ] || fail "loops: default $P1, $S2 $P2"
[ "$(jq -c '[.agents[].name]' "$STATE/desired.json")" = '["main"]' ] || fail "default desired: $(jq -c '[.agents[].name]' "$STATE/desired.json")"
[ "$(jq -c '[.agents[].name]' "$STATE2/desired.json")" = '["w2"]' ] || fail "$S2 desired: $(jq -c '[.agents[].name]' "$STATE2/desired.json")"
wait_eq "default bindings: main only" 30 "[\"$A1\"]" jq -c keys "$STATE/bindings.json"
wait_eq "$S2 bindings: w2 only" 30 "[\"$A2\"]" jq -c keys "$STATE2/bindings.json"
grep -q "session=default state=$STATE\$" "$STATE/loop.log" || fail "default loop.log: $(cat "$STATE/loop.log")"
grep -q "session=$S2 state=$STATE2\$" "$STATE2/loop.log" || fail "$S2 loop.log: $(cat "$STATE2/loop.log")"
[ ! -e "$STATE/sessions/bare" ] || fail "a state dir for session bare: $(ls -R "$STATE/sessions/bare")"
pgrep -fc 'node/loop\.js' | grep -qx 2 || fail "expected 2 loops: $(pgrep -fa 'node/loop\.js')"

say "3. the reconcile action of a session touches only that session's loop"
kill "$P2"
wait_for "$S2 loop stopped" 10 bash -c "! kill -0 $P2"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
herdr --session bare plugin action invoke reconcile --plugin rostr >/dev/null
sleep 3
loop2_running && fail "the default session's (or bare's) reconcile action started $S2's loop"
[ "$(loop_pid)" = "$P1" ] && alive "$P1" || fail "the default loop changed: $P1 → $(loop_pid)"
[ ! -e "$STATE/sessions/bare" ] || fail "bare's reconcile action made a state dir"
h2 plugin action invoke reconcile --plugin rostr >/dev/null
wait_for "$S2's reconcile action starts its loop" 15 loop2_running
P2=$(loop2_pid)
[ "$(loop_pid)" = "$P1" ] && alive "$P1" || fail "$S2's action touched the default loop: $P1 → $(loop_pid)"
h2 plugin action invoke reconcile --plugin rostr >/dev/null
sleep 3
[ "$(loop2_pid)" = "$P2" ] && alive "$P2" || fail "a second reconcile action replaced $S2's running loop"

say "4. $S2's herdr is killed and started again: w2 comes back; the default session is untouched"
MAIN_PANE=$(pane_of main); MAIN_TERM=$(herdr agent get main | jq -r .result.agent.terminal_id); MAIN_LAUNCHES=$(herdr_events "$A1")
W2_LAUNCHES=$(herdr_events "$A2")
kill -KILL "$H2_PID"; wait "$H2_PID" 2>/dev/null || true
wait_for "$S2 loop exits with its herdr" 15 bash -c "! kill -0 $P2"
herdr2_start
wait_for "w2 back in $S2" 60 h2 agent get w2
wait_for "$S2's startup hook started a new loop" 15 loop2_running
[ "$(loop2_pid)" != "$P2" ] || fail "no new $S2 loop"
wait_eq "w2 bound to its new pane" 60 "$(h2 agent get w2 | jq -r .result.agent.pane_id)" contact_pane "$A2"
[ "$(herdr_events "$A2")" -gt "$W2_LAUNCHES" ] || fail "w2: no launch recorded after the restart"
[ "$(loop_pid)" = "$P1" ] && alive "$P1" || fail "the default loop changed: $P1 → $(loop_pid)"
[ "$(pane_of main)" = "$MAIN_PANE" ] && [ "$(herdr agent get main | jq -r .result.agent.terminal_id)" = "$MAIN_TERM" ] || fail "main moved"
[ "$(herdr_events "$A1")" = "$MAIN_LAUNCHES" ] || fail "main relaunched: $(events "$A1" | jq -c '[.events[].type]')"
[ "$(node_state "$NODE_ID")" = online ] || fail "node 1 $(node_state "$NODE_ID")"
herdr agent get w2 >/dev/null 2>&1 && fail "w2 launched in the default session"

say PASS
