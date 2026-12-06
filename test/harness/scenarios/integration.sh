#!/usr/bin/env bash
# Node integration (spec §13): launch, rename, relabel, relaunch, Buzz attach/re-attach/detach, refusal,
# push-to-launch time, a pane closed by hand retires its agent, one loop per computer, loop exit when herdr stops,
# an agent's [links] follow its pane, its herdr workspace and pane tokens show on it.
set -euo pipefail
. /rostr/test/harness/lib.sh

say "setup: rostr server, node accepting 'personal', herdr with the rostr plugin linked"
setup personal
identity it
A=$(agent "IT Alpha" claude cl "$TMP/a")
B=$(agent it-beta omp omp "$TMP/b" personal '"workspace_label":"IT beta label"')
printf '\n[links]\nweb = "https://workstation.example.net:7317/?pane={pane_id}"\n' >>"$HOME/.config/rostr/node.toml"
web_for() { echo "https://workstation.example.net:7317/?pane=$(jq -rn --arg p "$1" '$p|@uri')"; } # <pane>: the filled template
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

say "3. the server has each agent's observed address, session and links"
P=$(pane_of it-alpha)
wait_eq "contact for it-alpha" 40 "$P" contact_pane "$A"
wait_eq "contact for it-beta" 40 "$(pane_of it-beta)" contact_pane "$B"
wait_for "it-alpha's session recorded" 40 session_recorded "$A"
wait_for "it-beta's session recorded" 40 session_recorded "$B"
wait_eq "it-alpha's web link opens its pane" 40 "$(web_for "$P")" agent_field "$A" links.web

say "3b. tokens: the bound pane's herdr workspace and pane tokens show on the agent, byte-exact; a change is tokens_changed; cleared, gone"
WS=$(herdr agent get it-alpha | jq -r .result.agent.workspace_id)
GLYPH=$'\U000F04C2'
tokens_of() { api GET "/v1/agents/$1" | jq -c .agent.tokens; } # <agent>
token_json() { jq -cn --arg t "$1" '[{source:"herdr-workspace",name:"mr_opened",text:$t}]'; } # <text>
herdr workspace report-metadata "$WS" --source test --token "mr_opened=$GLYPH 3" >/dev/null
wait_eq "it-alpha shows its workspace token" 40 "$(token_json "$GLYPH 3")" tokens_of "$A"
herdr workspace report-metadata "$WS" --source test --token "mr_opened=$GLYPH 4" >/dev/null
wait_eq "it-alpha's token changed" 40 "$(token_json "$GLYPH 4")" tokens_of "$A"
[ "$(events "$A" | jq -c '[.events[] | select(.type=="tokens_changed") | .data.new] | last')" = "$(token_json "$GLYPH 4")" ] \
  || fail "no tokens_changed to '$GLYPH 4': $(events "$A" | jq -c '[.events[] | select(.type=="tokens_changed")]')"
PANE_TOKEN='{"source":"herdr-pane","name":"prompt","text":"hello"}'
herdr pane report-metadata "$P" --source test --token prompt=hello >/dev/null
wait_eq "it-alpha shows its pane token next to the workspace token" 40 "[$PANE_TOKEN,$(token_json "$GLYPH 4" | jq -c '.[0]')]" tokens_of "$A"
herdr pane report-metadata "$P" --source test --clear-token prompt >/dev/null
wait_eq "it-alpha's pane token cleared" 40 "$(token_json "$GLYPH 4")" tokens_of "$A"
herdr workspace report-metadata "$WS" --source test --clear-token mr_opened >/dev/null
wait_eq "it-alpha's token cleared" 40 "[]" tokens_of "$A"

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
settle
n=$(herdr agent list | jq '.result.agents | length')
[ "$n" = 2 ] || fail "expected 2 agents, got $n"

say "8. the pane's shell dies (pane.exited): relaunched in a new pane, resuming its session; the buzz channel is re-attached there"
S=$(agent_field "$A" session_id)
pane_die "$P"
wait_for "it-alpha back" 30 herdr agent get it-alpha
P2=$(pane_of it-alpha)
[ "$P2" != "$P" ] || fail "it-alpha still reported in closed pane $P"
wait_eq "contact moved to the new pane" 40 "$P2" contact_pane "$A"
wait_eq "it-alpha's web link moved to the new pane" 40 "$(web_for "$P2")" agent_field "$A" links.web
[ "$(launch_line "$P2")" = "claude --chrome --dangerously-skip-permissions --effort high --resume $S" ] \
  || fail "relaunch did not resume $S through cl: $(launch_line "$P2")"
wait_for "resumed event" 20 has_event "$A" resumed
wait_for "bridge on the new pane $P2" 30 bridge_on "$P2"
[ "$(bridge_pid "$P2")" != "$BRIDGE1" ] || fail "bridge pid unchanged after relaunch"
wait_for "old bridge $BRIDGE1 stopped" 10 bash -c "! kill -0 $BRIDGE1 2>/dev/null"
[ ! -e "$(mark_of "$P")" ] || fail "mark for the dead pane $P left behind"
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
N=$(starts "$B")
quit_agent "$PB"
wait_for "the node holds it-beta" 20 jq -e --arg id "$B" '.[$id].held' "$STATE/backoff.json"
herdr pane run "$PB" "omp --continue" >/dev/null
sleep $((HOLD_S + PASS_S + 5))   # past the hold, plus a pass: the hand restart is what keeps it from a second launch
[ "$(starts "$B")" = "$N" ] || fail "it-beta launched again while restarted by hand in $PB"
[ "$(pane_of it-beta)" = "$PB" ] || fail "it-beta not back in $PB: $(pane_of it-beta)"
[ "$(herdr agent list | jq '.result.agents | length')" = 2 ] || fail "expected 2 agents after the hand restart"

say "11. the agent quits and nobody restarts it → relaunched after the ${HOLD_S} s hold, in its own pane"
quit_agent "$PB"
T0=$(date +%s)
wait_eq "it-beta relaunched" $((HOLD_S + 30)) $((N + 1)) starts "$B"
(( $(date +%s) - T0 >= HOLD_S )) || fail "it-beta relaunched before the hold ended"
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

say "14. a pane closed by hand (herdr pane close): its agent is retired by the node and not relaunched"
PD=$(pane_of it-delta)
N=$(wc -l <"$FAKE/launches.log")
herdr pane close "$PD" >/dev/null
wait_eq "it-delta retired" 30 retired agent_field "$D" status
events "$D" | jq -e --arg p "$PD" 'any(.events[]; .type=="agent_retired" and .data.by=="node" and .data.cause=="owner" and .data.reason=="closed" and .data.instance_id==$p)' >/dev/null \
  || fail "no agent_retired event with cause owner, reason closed for $PD"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
herdr agent get it-delta >/dev/null 2>&1 && fail "the retired it-delta was relaunched"
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched after the hand close: $(tail -n +$((N + 1)) "$FAKE/launches.log")"
wait_eq "the closed pane is forgotten once retired" 30 0 jq length "$STATE/ended.json"

say "15. one loop per computer: rostr-node run refuses while the loop runs"
rc=0; timeout 5 rostr-node run 2>/dev/null || rc=$?
[ "$rc" = 1 ] || fail "rostr-node run should exit 1 while a loop runs (exit $rc)"

say "16. herdr stops → the loop exits"
herdr_stop
wait_for "loop exit" 15 bash -c "! kill -0 $LOOP 2>/dev/null"
[ ! -e "$STATE/loop.pid" ] || fail "loop.pid left behind"

say PASS
