#!/usr/bin/env bash
# Buzz two-way sync (spec §6.3): a bridge attached by hand in herdr is saved to rostr; one detached by hand
# while the agent is still in its pane is removed and stays off. A crash, a herdr restart and a pane whose
# process died are accidents: rostr puts the bridge back and keeps the channel.
set -euo pipefail
. /rostr/test/harness/lib.sh

# What herdr-buzz's popup runs: `bridge attach|detach <pane>` (the popup names the identity itself).
hand() { HERDR_PLUGIN_STATE_DIR=$MARKS BUZZ_AGENT_NAME=${3:-} "$ROOT/test/harness/bin/bridge" "$1" "$2" >/dev/null; }
nudge() { herdr plugin action invoke reconcile --plugin rostr >/dev/null; }  # instead of waiting for the idle pass
buzz() { api GET "/v1/agents/$A/contact" | jq -r '[.channels[] | select(.type=="buzz") | "\(.id) \(.state)"] | join(",")'; }
buzz_by_hand() { events "$A" | jq -r --arg t "$1" '[.events[] | select(.type==$t and .data.by=="hand")] | length'; }

say "setup: one agent, no Buzz channel"
setup personal
identity handy
A=$(agent handy omp omp "$TMP/agents/handy")
herdr_start
wait_for "handy running" 30 herdr agent get handy
P=$(pane_of handy)

say "1. attached by hand → saved to rostr as the agent's Buzz channel; the running bridge is kept"
hand attach "$P" handy
PID=$(bridge_pid "$P")
nudge
wait_for "buzz channel saved and attached" 30 bash -c "[[ \"\$(curl -sf -H 'authorization: Bearer $OWNER' $URL/v1/agents/$A/contact | jq -r '.channels[] | select(.type==\"buzz\") | .state')\" == attached ]]"
CH=$(buzz | cut -d' ' -f1)
api GET "/v1/agents/$A/contact" | jq -e '.channels[] | select(.type=="buzz") | .config == {identity: "handy", channel: "chan-handy"}' >/dev/null \
  || fail "saved config: $(api GET "/v1/agents/$A/contact" | jq -c '.channels[] | select(.type=="buzz") | .config')"
[ "$(buzz_by_hand channel_added)" = 1 ] || fail "no channel_added by hand"
[ "$(bridge_pid "$P")" = "$PID" ] || fail "the hand-attached bridge was restarted"

say "2. the bridge crashes (bridge status: died) → rostr reattaches it; the channel stays"
kill "$PID"
wait_eq "bridge status says died" 10 died bridge_state "$P"
nudge
wait_for "a new bridge" 30 bash -c "p=\$(cat '$(mark_of "$P")' 2>/dev/null) && [ \"\$p\" != $PID ] && kill -0 \$p"
[ "$(buzz)" = "$CH attached" ] || wait_eq "channel kept" 30 "$CH attached" buzz
[ "$(buzz_by_hand channel_removed)" = 0 ] || fail "a crashed bridge was read as detached by hand"

say "3. herdr killed and restarted → the agent and its bridge come back; the channel stays"
herdr_kill
herdr_start
wait_for "handy back" 60 herdr agent get handy
P=$(pane_of handy)
wait_for "bridge back on $P" 60 bridge_on "$P"
wait_eq "channel kept" 30 "$CH attached" buzz

say "4. the agent's pane dies (herdr-buzz's clean-up deletes the record) → relaunched, bridge back, channel kept"
pane_die "$P"
hand detach "$P"
wait_for "handy relaunched" 60 bash -c "p=\$(herdr agent get handy 2>/dev/null | jq -r '.result.agent.pane_id // empty') && [ -n \"\$p\" ] && [ \"\$p\" != '$P' ]"
P=$(pane_of handy)
wait_for "bridge on the new pane $P" 60 bridge_on "$P"
wait_eq "channel kept" 30 "$CH attached" buzz

say "5. detached by hand while the agent is in its pane (bridge status: detached) → removed from rostr and stays off"
wait_for "a pass saw it attached on $P" 30 jq -e --arg p "$P" --arg ch "$CH" '.[$ch].instance_id == $p' "$STATE/attachments.json"
hand detach "$P"
[ "$(bridge_state "$P")" = detached ] || fail "bridge status after a hand detach: $(bridge_state "$P")"
nudge
wait_eq "channel removed" 30 "" buzz
[ "$(buzz_by_hand channel_removed)" = 1 ] || fail "no channel_removed by hand"
nudge; settle
! bridge_on "$P" || fail "rostr reattached a bridge that was detached by hand"
[ "$(buzz_by_hand channel_removed)" = 1 ] || fail "removed twice"

say "6. attached by hand again → saved again"
hand attach "$P" handy
nudge
wait_for "saved again" 30 bash -c "[[ \"\$(curl -sf -H 'authorization: Bearer $OWNER' $URL/v1/agents/$A/contact | jq -r '.channels[] | select(.type==\"buzz\") | .state')\" == attached ]]"
[ "$(buzz_by_hand channel_added)" = 2 ] || fail "expected a second channel_added by hand"
health | jq -e '.status=="ok"' >/dev/null || fail "/health not ok: $(health)"

say PASS
