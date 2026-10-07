#!/usr/bin/env bash
# Restart recovery (spec §13 acceptance, in the harness instead of on a working computer): herdr is killed
# and started again; rostr-node, started by herdr's startup hook, brings every agent back with its profile,
# herdr name, label and session, and re-attaches Buzz; an agent that never reported a session (no herdr
# integration, like omp agents started before it was installed) continues the newest session in its
# folder; nothing is retired. Then: the rostr server goes away and the node keeps reconciling; a session the
# agent never saved is started fresh; a new agent launches within 10 s.
set -euo pipefail
. /rostr/test/harness/lib.sh

say "setup: four agents, two in one workspace (a project agent beside its exec), one on Buzz, one silent"
setup personal
identity ops
OPS=$(agent ops omp omp "$TMP/agents/ops")
CTO=$(agent CTO claude cl "$TMP/agents/CTO" personal '"workspace_label":"CTO"')
PRJ=$(agent CTO__display omp omp "$TMP/agents/CTO/projects/display" personal '"workspace_label":"CTO"')
QUIET=$(agent quiet omp omp-silent "$TMP/agents/quiet")
api POST "/v1/agents/$OPS/channels" '{"type":"buzz","config":{"identity":"ops"}}' >/dev/null
herdr_start
for a in ops cto cto__display quiet; do wait_for "$a running" 30 herdr agent get $a; done
for id in $OPS $CTO $PRJ; do wait_for "session of $id recorded" 40 session_recorded "$id"; done
wait_for "ops bridged" 30 bridge_on "$(pane_of ops)"
wait_eq "/health ok" 30 ok bash -c "curl -sf $URL/health | jq -r .status"
declare -A SESSION
for id in $OPS $CTO $PRJ; do SESSION[$id]=$(agent_field "$id" session_id); done
OPS_PANE=$(pane_of ops)
QUIET_FILE=$(grep -lx "$(pane_of quiet)" "$FAKE"/omp/*)   # quiet's session, known only to the agent
[ "$(agent_field "$QUIET" session_id)" = null ] || fail "quiet reported a session"

say "1. herdr is killed (as by the OOM killer) and started again"
herdr_kill
wait_for "node seen disconnected" 30 bash -c "[ \"\$(curl -sf -H 'authorization: Bearer $OWNER' $URL/v1/nodes/$NODE_ID | jq -r .node.state)\" != online ]"
T0=$(date +%s)
herdr_start
for a in ops cto cto__display quiet; do wait_for "$a back" 60 herdr agent get $a; done
wait_for "ops bridged again" 30 bridge_on "$(pane_of ops)"
wait_eq "/health ok again" 60 ok bash -c "curl -sf $URL/health | jq -r .status"
echo "   recovered in $(( $(date +%s) - T0 )) s"

say "2. every agent resumed its own session through its own profile, once"
resumed() { events "$1" | jq '[.events[] | select(.type=="resumed" and .data.session_changed==false)] | length'; }
for id in $OPS $CTO $PRJ; do
  wait_eq "$id: one resumed event with session_changed false" 30 1 resumed "$id"
  [ "$(agent_field "$id" session_id)" = "${SESSION[$id]}" ] || fail "session of $id changed: ${SESSION[$id]} → $(agent_field "$id" session_id)"
done
[ "$(launch_line "$(pane_of ops)")" = "omp --resume=${SESSION[$OPS]}" ] || fail "ops: $(launch_line "$(pane_of ops)")"
[ "$(launch_line "$(pane_of cto)")" = "claude --chrome --dangerously-skip-permissions --effort high --resume ${SESSION[$CTO]}" ] \
  || fail "CTO not resumed through its cl profile (herdr's own restore would run a bare claude --resume): $(launch_line "$(pane_of cto)")"
[ "$(launch_line "$(pane_of quiet)")" = "omp --continue" ] || fail "quiet: $(launch_line "$(pane_of quiet)")"
[ "$(sed -n 2p "$QUIET_FILE")" = "$(pane_of quiet)" ] || fail "quiet did not continue its own session $QUIET_FILE"
wait_for "quiet: launched, continued" 30 bash -c \
  "curl -sf -H 'authorization: Bearer $OWNER' '$URL/v1/events?agent=$QUIET' | jq -e '[.events[] | select(.type==\"launched\" and .data.continued==true)] | length == 2'"
[ "$(herdr agent list | jq '.result.agents | length')" = 4 ] || fail "expected 4 agents after the restart"
[ "$(retired_count)" = 0 ] || fail "the restart retired an agent: $(api GET '/v1/events?since=0&limit=1000' | jq -c '[.events[] | select(.type=="agent_retired")]')"

say "3. names and labels restored; the project agent shares its exec's workspace"
[ "$(label_of "$(herdr agent get ops | jq -r .result.agent.workspace_id)")" = ops ] || fail "ops label"
W=$(herdr agent get cto | jq -r .result.agent.workspace_id)
[ "$(label_of "$W")" = CTO ] || fail "CTO label"
[ "$(herdr agent get cto__display | jq -r .result.agent.workspace_id)" = "$W" ] || fail "cto__display not in the CTO workspace"

say "4. contact has the new panes; Buzz re-attached on ops' pane; no conflict or failed channel"
wait_eq "ops contact" 30 "$(pane_of ops)" contact_pane "$OPS"
api GET "/v1/agents/$OPS/contact?type=buzz" | jq -e '.channels[0].state == "attached"' >/dev/null || fail "ops buzz not attached"
[ "$(count_events "$OPS" channel_attached)" -ge 2 ] || fail "ops: no channel_attached after the restart"
for id in $OPS $CTO $PRJ; do
  for t in conflict channel_failed; do [ "$(count_events "$id" $t)" = 0 ] || fail "$id: $t event"; done
done
echo "   ops was in $OPS_PANE, now $(pane_of ops)"

say "5. the rostr server goes away: the node keeps reconciling from its cached desired state"
server_stop
P=$(pane_of cto)
pane_die "$P"
wait_for "CTO relaunched without the server" 30 herdr agent get cto
P2=$(pane_of cto)
[ "$(launch_line "$P2")" = "claude --chrome --dangerously-skip-permissions --effort high --resume ${SESSION[$CTO]}" ] || fail "CTO relaunch: $(launch_line "$P2")"
server_start
wait_eq "the node reports the new pane once the server is back" 60 "$P2" contact_pane "$CTO"
wait_for "the relaunch, buffered while the server was down, reached the server" 30 \
  bash -c "[ \"\$(curl -sf -H 'authorization: Bearer $OWNER' '$URL/v1/events?agent=$CTO' | jq '[.events[] | select(.type==\"resumed\")] | length')\" -ge 2 ]"

say "6. a session the agent never saved: the resume exits, the node starts it fresh in the same pane"
rm "${SESSION[$OPS]}"
P=$(pane_of ops)
pane_die "$P"
wait_for "ops back" 30 herdr agent get ops
wait_for "launched with resume_failed" 30 bash -c \
  "curl -sf -H 'authorization: Bearer $OWNER' '$URL/v1/events?agent=$OPS' | jq -e 'any(.events[]; .type==\"launched\" and .data.resume_failed==\"${SESSION[$OPS]}\")'"
wait_for "a new session recorded" 30 bash -c "[ \"\$(curl -sf -H 'authorization: Bearer $OWNER' $URL/v1/agents/$OPS | jq -r .agent.session_id)\" != '${SESSION[$OPS]}' ]"
wait_for "ops bridged on its new pane" 30 bridge_on "$(pane_of ops)"

say "7. a new agent: POST /v1/agents → running within 10 s"
T0=$(date +%s%N)
NEW=$(agent newcomer omp omp "$TMP/agents/newcomer")
wait_for "newcomer running" 10 herdr agent get newcomer
echo "   launched in $(( ($(date +%s%N) - T0) / 1000000 )) ms"
wait_eq "newcomer contact" 30 "$(pane_of newcomer)" contact_pane "$NEW"

say "8. retired: rostr leaves the pane alone"
api POST "/v1/agents/$NEW/retire" >/dev/null
PN=$(pane_of newcomer)
herdr plugin action invoke reconcile --plugin rostr >/dev/null
sleep 3
herdr agent list | jq -e --arg p "$PN" 'any(.result.agents[]; .pane_id==$p)' >/dev/null || fail "retired agent's pane was touched"
wait_eq "/health ok" 40 ok bash -c "curl -sf $URL/health | jq -r .status"

say PASS
