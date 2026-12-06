#!/usr/bin/env bash
# Hand closes and accidents (spec §6.3): a pane closed by hand while herdr runs and the client watches retires its
# agent — `herdr pane close`, `herdr workspace close` (herdr announces only the workspace) or `herdr tab close`
# (herdr announces only the tab, an event the client does not even subscribe to: its timer pass finds the pane
# gone) — and it is not relaunched. A herdr stop and start, a herdr kill and start, and a pane closed while the
# client was not running retire nothing: every agent comes back. A hand close seen while the server is down
# survives a client restart and is retired once the server is back.
set -euo pipefail
. /rostr/test/harness/lib.sh

NAMES=(apple berry cherry damson elder fig)
declare -A ID
say "setup: ${#NAMES[@]} agents"
setup personal
for n in "${NAMES[@]}"; do ID[$n]=$(agent "$n" omp omp "$TMP/agents/$n"); done
herdr_start
all_back() { # every agent of NAMES (or the ones named) runs and the server has its pane, so this client run has seen it
  local n
  for n in "${@:-${NAMES[@]}}"; do wait_for "$n running" 60 herdr agent get "$n"; done
  for n in "${@:-${NAMES[@]}}"; do wait_eq "$n bound to its pane" 60 "$(pane_of "$n")" contact_pane "${ID[$n]}"; done
}
none_retired() { [ "$(retired_count)" = 0 ] || fail "$1 retired: $(api GET '/v1/events?since=0&limit=1000' | jq -c '[.events[] | select(.type=="agent_retired") | .data]')"; }
closed_by_hand() { # <name> <pane>: retired by the node for that closed pane
  wait_eq "$1 retired" 30 retired agent_field "${ID[$1]}" status
  events "${ID[$1]}" | jq -e --arg p "$2" 'any(.events[]; .type=="agent_retired" and .data.by=="node" and .data.cause=="owner" and .data.reason=="closed" and .data.instance_id==$p)' >/dev/null \
    || fail "$1: no agent_retired event with cause owner, reason closed for $2"
}
restart_loop() {
  local old; old=$(loop_pid)
  kill "$old"; wait_for "loop $old stopped" 10 bash -c "! kill -0 $old 2>/dev/null"
  [ "${1:-}" = stopped ] && return 0
  herdr plugin action invoke reconcile --plugin rostr >/dev/null
  wait_for "a new loop" 15 loop_running
}
all_back

say "1. herdr server stop, then start: nothing retired, every agent back"
herdr_stop
herdr_start
all_back
settle
none_retired "the stop and start"

say "2. herdr killed, then started: nothing retired, every agent back"
herdr_kill
herdr_start
all_back
settle
none_retired "the kill and start"

say "3. a pane closed while the client was not running: not a hand close; the agent comes back"
restart_loop stopped
P=$(pane_of fig)
herdr pane close "$P" >/dev/null
herdr plugin action invoke reconcile --plugin rostr >/dev/null
wait_for "a new loop" 15 loop_running
wait_for "fig back in a new pane" 30 bash -c "p=\$(herdr agent get fig 2>/dev/null | jq -r '.result.agent.pane_id // empty') && [ -n \"\$p\" ] && [ \"\$p\" != '$P' ]"
all_back fig
settle
none_retired "a close the client did not see"

say "4. herdr pane close: retired"
P=$(pane_of apple)
herdr pane close "$P" >/dev/null
closed_by_hand apple "$P"

say "5. herdr workspace close: retired"
P=$(pane_of berry)
herdr workspace close "$(herdr agent get berry | jq -r .result.agent.workspace_id)" >/dev/null
closed_by_hand berry "$P"

say "6. herdr tab close (no pane or workspace event): retired on the next timer pass"
P=$(pane_of cherry)
W=$(herdr agent get cherry | jq -r .result.agent.workspace_id)
T=$(herdr agent get cherry | jq -r .result.agent.tab_id)
herdr tab create --workspace "$W" --cwd "$TMP" >/dev/null   # a second tab, so closing cherry's leaves the workspace open
herdr tab close "$T" >/dev/null
herdr workspace list | jq -e --arg w "$W" 'any(.result.workspaces[]; .workspace_id==$w)' >/dev/null || fail "the workspace closed with the tab"
wait_eq "cherry retired" 45 retired agent_field "${ID[cherry]}" status
closed_by_hand cherry "$P"

say "7. none of them relaunched; the others untouched"
N=$(wc -l <"$FAKE/launches.log")
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
for n in apple berry cherry; do herdr agent get "$n" >/dev/null 2>&1 && fail "the retired $n was relaunched"; done
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched after the hand closes: $(tail -n +$((N + 1)) "$FAKE/launches.log")"
for n in damson elder fig; do herdr agent get "$n" >/dev/null || fail "$n went away"; done
[ "$(retired_count)" = 3 ] || fail "expected 3 retired agents, got $(retired_count)"
wait_eq "closed panes forgotten once retired" 30 0 jq length "$STATE/ended.json"

say "8. a hand close while the server is down survives a client restart and is retired once the server is back"
server_stop
P=$(pane_of damson)
herdr pane close "$P" >/dev/null
wait_for "the close recorded" 20 jq -e --arg id "${ID[damson]}" '.[$id].cause == "owner"' "$STATE/ended.json"
restart_loop
N=$(wc -l <"$FAKE/launches.log")
settle
herdr agent get damson >/dev/null 2>&1 && fail "damson relaunched after the client restart"
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched while the close was pending: $(tail -n +$((N + 1)) "$FAKE/launches.log")"
server_start
closed_by_hand damson "$P"
wait_eq "the pending close forgotten once retired" 30 0 jq length "$STATE/ended.json"
[ "$(retired_count)" = 4 ] || fail "expected 4 retired agents, got $(retired_count)"
herdr agent get elder >/dev/null || fail "elder went away"

say PASS
