#!/usr/bin/env bash
# Node integration (spec §13): launch, rename, relabel, relaunch, Buzz attach/re-attach/detach, refusal,
# push-to-launch time, one loop per computer, loop exit when herdr stops.
set -euo pipefail
. /rostr/test/harness/lib.sh

say "setup: rostr server, node accepting 'personal', herdr with the rostr plugin linked"
setup personal
identity it
A=$(agent "IT Alpha" claude cl "$TMP/a")
B=$(agent it-beta omp omp "$TMP/b" personal '"workspace_label":"IT beta label"')
herdr_start
wait_for "herdr's startup hook started rostr-node" 15 loop_running
LOOP=$(loop_pid)

say "1. launch + rename: both agents run under their herdr names"
wait_for "it-alpha launched and named" 30 herdr agent get it-alpha
wait_for "it-beta launched and named" 30 herdr agent get it-beta
[ "$(launch_line "$(pane_of it-alpha)")" = "claude --chrome --dangerously-skip-permissions --effort high" ] \
  || fail "it-alpha not started through its cl profile: $(launch_line "$(pane_of it-alpha)")"

say "2. labels: default = herdr name; an explicit label is used"
herdr workspace list | jq -e 'any(.result.workspaces[]; .label=="it-alpha")' >/dev/null || fail "no workspace labelled it-alpha"
herdr workspace list | jq -e 'any(.result.workspaces[]; .label=="IT beta label")' >/dev/null || fail "no workspace labelled 'IT beta label'"

say "3. the server has each agent's observed address and session"
P=$(pane_of it-alpha)
wait_eq "contact for it-alpha" 40 "$P" contact_pane "$A"
wait_eq "contact for it-beta" 40 "$(pane_of it-beta)" contact_pane "$B"
wait_for "it-alpha's session recorded" 40 session_recorded "$A"
wait_for "it-beta's session recorded" 40 session_recorded "$B"

say "4. buzz channel: the node starts the bridge on the agent's pane with the pinned identity"
CH=$(api POST "/v1/agents/$A/channels" '{"type":"buzz","config":{"identity":"it"}}' | jq -r .channel.id)
wait_eq "buzz channel attached" 30 attached channel_field "$A" "$CH" .state
bridge_on "$P" || fail "no live bridge for $P in $(mark_of "$P")"
grep -qx "attach $P it" "$MARKS/calls.log" || fail "bridge not run as 'attach $P' with BUZZ_AGENT_NAME=it"
[ "$(channel_field "$A" "$CH" .display.text)" = "Buzz #it" ] || fail "buzz display text: $(channel_field "$A" "$CH" .display)"
BRIDGE1=$(bridge_pid "$P")

say "5. rename: a wrong herdr name is repaired (the plugin's reconcile action)"
herdr agent rename "$P" wrongname >/dev/null
herdr plugin action invoke reconcile --plugin rostr >/dev/null
wait_for "it-alpha renamed back" 15 herdr agent get it-alpha

say "6. relabel: a wrong workspace label is repaired (workspace.renamed event)"
WB=$(herdr workspace list | jq -r '.result.workspaces[] | select(.label=="IT beta label") | .workspace_id')
herdr workspace rename "$WB" wrong-label >/dev/null
wait_eq "label repaired" 15 "IT beta label" label_of "$WB"

say "7. no duplicate after another pass"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
sleep 5
n=$(herdr agent list | jq '.result.agents | length')
[ "$n" = 2 ] || fail "expected 2 agents, got $n"

say "8. relaunch after pane close, resuming its session; the buzz channel is re-attached on the new pane"
S=$(agent_field "$A" session_id)
herdr pane close "$P" >/dev/null
wait_for "it-alpha back" 30 herdr agent get it-alpha
P2=$(pane_of it-alpha)
[ "$P2" != "$P" ] || fail "it-alpha still reported in closed pane $P"
wait_eq "contact moved to the new pane" 40 "$P2" contact_pane "$A"
[ "$(launch_line "$P2")" = "claude --chrome --dangerously-skip-permissions --effort high --resume $S" ] \
  || fail "relaunch did not resume $S through cl: $(launch_line "$P2")"
wait_for "resumed event" 20 has_event "$A" resumed
wait_for "bridge on the new pane $P2" 30 bridge_on "$P2"
[ "$(bridge_pid "$P2")" != "$BRIDGE1" ] || fail "bridge pid unchanged after relaunch"
wait_for "old bridge $BRIDGE1 stopped" 10 bash -c "! kill -0 $BRIDGE1 2>/dev/null"
[ ! -e "$(mark_of "$P")" ] || fail "mark for the closed pane $P left behind"
wait_eq "buzz channel attached again" 30 attached channel_field "$A" "$CH" .state
[ "$(count_events "$A" channel_attached)" -ge 2 ] || fail "expected two channel_attached events for it-alpha"

say "9. channel removed → the node detaches the bridge; contact no longer lists it"
BRIDGE2=$(bridge_pid "$P2")
api DELETE "/v1/agents/$A/channels/$CH" >/dev/null
wait_for "bridge $BRIDGE2 stopped" 30 bash -c "! kill -0 $BRIDGE2 2>/dev/null"
[ ! -e "$(mark_of "$P2")" ] || fail "mark for $P2 left behind"
[ -z "$(channel_field "$A" "$CH" .id)" ] || fail "channel $CH still in contact"

say "10. the agent quits but its pane stays open; restarted there by hand within the hold → kept, no second launch"
PB=$(pane_of it-beta)
quit_agent() { # <pane>: the agent quits; its shell and pane stay
  kill -TERM -- "-$(herdr pane process-info --pane "$1" | jq -r .result.process_info.foreground_process_group_id)"
}
starts() { events "$B" | jq '[.events[] | select(.type=="launched" or .type=="resumed")] | length'; }
N=$(starts)
quit_agent "$PB"
sleep 4
herdr pane run "$PB" "omp --continue" >/dev/null
sleep 30
[ "$(starts)" = "$N" ] || fail "it-beta launched again while restarted by hand in $PB"
[ "$(pane_of it-beta)" = "$PB" ] || fail "it-beta not back in $PB: $(pane_of it-beta)"
[ "$(herdr agent list | jq '.result.agents | length')" = 2 ] || fail "expected 2 agents after the hand restart"

say "11. the agent quits and nobody restarts it → relaunched after the 20 s hold, in its own pane"
quit_agent "$PB"
T0=$(date +%s)
wait_eq "it-beta relaunched" 70 $((N + 1)) starts
(( $(date +%s) - T0 >= 20 )) || fail "it-beta relaunched before the hold ended"
wait_eq "it-beta back in $PB" 20 "$PB" pane_of it-beta

say "12. launch_refused for a space this node does not accept"
C=$(agent it-gamma omp omp "$TMP/c" other)
wait_for "launch_refused event for it-gamma" 15 has_event "$C" launch_refused
if herdr agent get it-gamma >/dev/null 2>&1; then fail "it-gamma was launched"; fi
health | jq -e '.status=="degraded"' >/dev/null || fail "/health not degraded after launch_refused"

say "13. POST /v1/agents → the agent runs within 10 s plus its own start-up"
D=$(agent it-delta omp omp "$TMP/d")
wait_for "it-delta running" 12 herdr agent get it-delta
wait_for "it-delta launched event" 20 has_event "$D" launched

say "14. one loop per computer: rostr-node run refuses while the loop runs"
rc=0; timeout 5 rostr-node run 2>/dev/null || rc=$?
[ "$rc" = 1 ] || fail "rostr-node run should exit 1 while a loop runs (exit $rc)"

say "15. herdr stops → the loop exits"
herdr_stop
wait_for "loop exit" 15 bash -c "! kill -0 $LOOP 2>/dev/null"
[ ! -e "$STATE/loop.pid" ] || fail "loop.pid left behind"

say PASS
