#!/usr/bin/env bash
# Program exits (spec §6.3): agents the node registers by itself have relaunch_on_exit false. While herdr runs and the
# client watches, such an agent that quits in its pane (the pane stays) or whose pane dies (pane.exited) is retired
# (reason exited) and never relaunched, no hold; its pane is not registered again until a program is started there
# again, which registers a new agent. An exit seen while the server is down survives a client restart. An agent made by
# a person (relaunch_on_exit true) that quits is relaunched after the hold. A herdr kill and start brings back
# every agent of both kinds and retires nothing.
set -euo pipefail
. /rostr/test/harness/lib.sh

say "setup: keeper (made through the API), [register] in node.toml"
setup personal
cat >>"$HOME/.config/rostr/node.toml" <<'EOF'

[register]
space = "personal"
profiles = { omp = "omp" }
EOF
KEEP=$(agent keeper omp omp "$TMP/agents/keeper")
[ "$(agent_field "$KEEP" relaunch_on_exit)" = true ] || fail "keeper not relaunched on exit"
herdr_start
wait_for "keeper running" 30 herdr agent get keeper

live_in() { api GET /v1/agents | jq -r --arg d "$1" '[.agents[] | select(.cwd==$d) | .id] | join(" ")'; } # <dir>: live agents there
any_live_in() { [ -n "$(live_in "$1")" ]; }
exited() { # <agent> <pane>: retired by the node because its program ended in that pane
  wait_eq "$1 retired" 45 retired agent_field "$1" status
  events "$1" | jq -e --arg p "$2" 'any(.events[]; .type=="agent_retired" and .data.by=="node" and .data.cause=="program" and .data.reason=="exited" and .data.instance_id==$p)' >/dev/null \
    || fail "$1: no agent_retired event with reason exited for $2: $(events "$1" | jq -c '[.events[] | select(.type=="agent_retired") | .data]')"
}
started_by_hand() { # <label>: sets PANE and ID once the node registered it, bound to its pane
  local dir=$TMP/plain/$1
  mkdir -p "$dir"
  PANE=$(herdr workspace create --cwd "$dir" --label "$1" --no-focus | jq -r .result.root_pane.pane_id)
  herdr pane run "$PANE" omp >/dev/null
  wait_for "$1 registered" 30 any_live_in "$dir"
  ID=$(live_in "$dir")
  wait_eq "$1 bound to its pane" 30 "$PANE" contact_pane "$ID"
}
all_back() { # <name> <id>…: each runs and the server has its pane, so this client run has seen it running
  while [ $# -gt 0 ]; do
    wait_for "$1 running" 60 herdr agent get "$1"
    wait_eq "$1 bound to its pane" 60 "$(pane_of "$1")" contact_pane "$2"
    shift 2
  done
}

say "1. agents started by hand are registered with relaunch_on_exit false"
started_by_hand solo; PS=$PANE SOLO=$ID
started_by_hand crash; PC=$PANE CRASH=$ID
for id in "$SOLO" "$CRASH"; do
  [ "$(agent_field "$id" relaunch_on_exit)" = false ] || fail "$id: registered with relaunch_on_exit $(agent_field "$id" relaunch_on_exit)"
  events "$id" | jq -e 'any(.events[]; .type=="adopted" and .data.by=="node" and .data.reason=="seen")' >/dev/null || fail "$id: no adopted event by the node"
done
all_back keeper "$KEEP" solo "$SOLO" crash "$CRASH"

say "2. herdr killed, then started: every agent of both kinds back, nothing retired"
herdr_kill
herdr_start
all_back keeper "$KEEP" solo "$SOLO" crash "$CRASH"
settle
[ "$(retired_count)" = 0 ] || fail "retired after the kill: $(api GET '/v1/events?since=0&limit=1000' | jq -c '[.events[] | select(.type=="agent_retired") | .data]')"

say "3. solo quits in its pane: retired, not relaunched (no hold), its pane not registered again"
PS=$(pane_of solo)
N=$(wc -l <"$FAKE/launches.log")
T0=$(date +%s)
quit_agent "$PS"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
exited "$SOLO" "$PS"
while (( $(date +%s) - T0 < HOLD_S + 2 * PASS_S )); do   # well past the hold an agent of a person would get
  [ -z "$(live_in "$TMP/plain/solo")" ] || fail "solo's pane registered again while its program is gone: $(live_in "$TMP/plain/solo")"
  sleep 2
done
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched after solo quit: $(tail -n +$((N + 1)) "$FAKE/launches.log")"
herdr agent get solo >/dev/null 2>&1 && fail "solo relaunched"
herdr pane list | jq -e --arg p "$PS" 'any(.result.panes[]; .pane_id==$p and .agent==null)' >/dev/null || fail "solo's pane is gone or runs an agent"
[ -z "$(live_in "$TMP/plain/solo")" ] || fail "solo's pane registered again: $(live_in "$TMP/plain/solo")"
wait_eq "the exit forgotten once retired" 30 0 jq length "$STATE/ended.json"

say "4. omp started again in solo's pane: a new agent is registered there"
herdr pane run "$PS" omp >/dev/null
wait_for "a new agent in solo's folder" 30 any_live_in "$TMP/plain/solo"
NEW=$(live_in "$TMP/plain/solo")
[ "$NEW" != "$SOLO" ] || fail "the retired agent came back"
events "$NEW" | jq -e --arg p "$PS" 'any(.events[]; .type=="adopted" and .data.by=="node" and .data.reason=="seen" and .data.instance_id==$p)' >/dev/null \
  || fail "no adopted event with reason seen for $PS"
[ "$(agent_field "$NEW" relaunch_on_exit)" = false ] || fail "the new agent is relaunched on exit"
wait_eq "the new agent bound to solo's pane" 30 "$PS" contact_pane "$NEW"

say "5. crash's pane dies (pane.exited) while the server is down: retired once it is back, never relaunched, also across a client restart"
PC=$(pane_of crash)
server_stop
N=$(wc -l <"$FAKE/launches.log")
pane_die "$PC"
wait_for "the exit recorded" 20 jq -e --arg id "$CRASH" '.[$id].cause == "program"' "$STATE/ended.json"
old=$(loop_pid); kill "$old"; wait_for "loop $old stopped" 10 bash -c "! kill -0 $old 2>/dev/null"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
wait_for "a new loop" 15 loop_running
settle
herdr agent get crash >/dev/null 2>&1 && fail "crash relaunched"
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched while the exit was pending: $(tail -n +$((N + 1)) "$FAKE/launches.log")"
server_start
exited "$CRASH" "$PC"
wait_eq "the exit forgotten once retired" 30 0 jq length "$STATE/ended.json"
herdr agent get crash >/dev/null 2>&1 && fail "crash relaunched after its retire"
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched after crash's retire: $(tail -n +$((N + 1)) "$FAKE/launches.log")"

say "6. keeper (made by a person) quits: relaunched after the ${HOLD_S} s hold in its own pane, not retired"
all_back keeper "$KEEP"
PK=$(pane_of keeper)
N=$(starts "$KEEP")
quit_agent "$PK"
T0=$(date +%s)
wait_eq "keeper relaunched" $((HOLD_S + 30)) $((N + 1)) starts "$KEEP"
(( $(date +%s) - T0 >= HOLD_S )) || fail "keeper relaunched before the hold ended"
wait_eq "keeper back in $PK" 20 "$PK" pane_of keeper
[ "$(agent_field "$KEEP" status)" != retired ] || fail "keeper retired"
[ "$(retired_count)" = 2 ] || fail "expected 2 retired agents (solo, crash), got $(retired_count)"

say PASS
