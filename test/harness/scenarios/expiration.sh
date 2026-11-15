#!/usr/bin/env bash
# Expiration is explicit permission to close a task worker, including while it is working. Exercise the CLI,
# API, real node and real herdr in this isolated container; persistent siblings and shared workspaces survive.
set -euo pipefail
. /rostr/test/harness/lib.sh

cli() { ROSTR_URL=$URL ROSTR_TOKEN=$OWNER node "$ROOT/bin/rostr" "$@"; }
when() { date -u -d "$1" +%Y-%m-%dT%H:%M:%S.000Z; }
pane_gone() { ! herdr pane list | jq -e --arg p "$1" 'any(.result.panes[]; .pane_id==$p)' >/dev/null; }
expired() {
  wait_eq "$1 retired after expiration" 30 retired agent_field "$1" status
  events "$1" | jq -e 'any(.events[]; .type=="agent_retired" and .data.reason=="expired")' >/dev/null \
    || fail "$1: no expiration retirement event"
  [ "$(count_events "$1" agent_retired)" = 1 ] || fail "$1 retired more than once"
}
restart_loop() {
  local old; old=$(loop_pid)
  kill "$old"
  wait_for "old client stopped" 10 bash -c "! kill -0 $old 2>/dev/null"
  herdr plugin action invoke reconcile --plugin rostr >/dev/null
  wait_for "new client running" 15 loop_running
}

say "setup: a permanent agent beside a working task worker"
setup personal
cat >>"$HOME/.config/rostr/node.toml" <<'EOF'

[profiles.working]
argv = ["omp"]
env = { FAKE_AGENT_WORKING = "1" }

[register]
space = "personal"
profiles = { omp = "omp" }
EOF
mkdir -p "$TMP/agents/keeper" "$TMP/agents/worker" "$TMP/agents/cleared" "$TMP/agents/offline" "$TMP/agents/already-expired"
KEEP=$(agent keeper omp omp "$TMP/agents/keeper" personal '"workspace_label":"shared"')
WORK=$(cli agent add --space personal --name worker --kind omp --node "$NODE_ID" --profile working \
  --cwd "$TMP/agents/worker" --label shared --expires "$(when '+5 minutes')" --json | jq -r .agent.id)
herdr_start
for name in keeper worker; do wait_for "$name running" 30 herdr agent get "$name"; done
wait_for "worker's own session recorded" 30 session_recorded "$WORK"
wait_eq "worker is working before expiry" 30 working agent_field "$WORK" status
KP=$(pane_of keeper) WP=$(pane_of worker)
WW=$(herdr agent get worker | jq -r .result.agent.workspace_id)
[ "$(herdr agent get keeper | jq -r .result.agent.workspace_id)" = "$WW" ] || fail "agents did not share their workspace"
PID=$(process_info "$WP" foreground_process_group_id)

say "1. a date expires naturally: the working process and only its pane are closed"
cli agent edit "$WORK" --expires "$(when '+3 seconds')" >/dev/null
wait_for "expired worker pane closed" 30 pane_gone "$WP"
wait_for "expired process ended" 15 bash -c "! kill -0 $PID 2>/dev/null"
expired "$WORK"
[ "$(pane_of keeper)" = "$KP" ] || fail "persistent sibling was moved or stopped"
herdr workspace list | jq -e --arg w "$WW" 'any(.result.workspaces[]; .workspace_id==$w)' >/dev/null || fail "shared workspace was removed"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
[ "$(starts "$WORK")" = 1 ] || fail "expired worker was relaunched"
[ "$(api GET /v1/agents | jq --arg cwd "$TMP/agents/worker" '[.agents[] | select(.cwd==$cwd)] | length')" = 0 ] || fail "expired worker was registered again"

say "2. clearing a date keeps that agent running after its former deadline"
CLEAR=$(cli agent add --space personal --name cleared --kind omp --node "$NODE_ID" --profile omp \
  --cwd "$TMP/agents/cleared" --expires "$(when '+5 minutes')" --json | jq -r .agent.id)
wait_for "cleared agent running" 30 herdr agent get cleared
CP=$(pane_of cleared)
cli agent edit "$CLEAR" --expires "$(when '+3 seconds')" >/dev/null
cli agent edit "$CLEAR" --expires none >/dev/null
settle
[ "$(pane_of cleared)" = "$CP" ] || fail "cleared expiration still closed its pane"
[ "$(agent_field "$CLEAR" retired_at)" = null ] || fail "cleared expiration retired its agent"

say "3. cleanup and its pending result survive an unreachable server and client restart"
OFF=$(cli agent add --space personal --name offline --kind omp --node "$NODE_ID" --profile omp \
  --cwd "$TMP/agents/offline" --expires "$(when '+5 minutes')" --json | jq -r .agent.id)
wait_for "offline worker running" 30 herdr agent get offline
wait_for "offline worker's session recorded" 30 session_recorded "$OFF"
OP=$(pane_of offline)
cli agent edit "$OFF" --expires "$(when '+5 seconds')" >/dev/null
DEADLINE=$(agent_field "$OFF" expires_at)
wait_eq "deadline cached by the client" 10 "$DEADLINE" jq -r --arg id "$OFF" '.agents[] | select(.id==$id) | .expires_at' "$STATE/desired.json"
server_stop
wait_for "pane cleaned up without server" 30 pane_gone "$OP"
restart_loop
settle
pane_gone "$OP" || fail "cached expired agent came back after restarting the client"
server_start
expired "$OFF"
[ "$(starts "$OFF")" = 1 ] || fail "offline expired agent relaunched"
for name in keeper cleared; do herdr agent get "$name" >/dev/null || fail "$name was touched by expiry cleanup"; done

say "4. an agent already expired at creation is retired without ever launching"
PAST=$(cli agent add --space personal --name already-expired --kind omp --node "$NODE_ID" --profile omp \
  --cwd "$TMP/agents/already-expired" --expires "$(when '-1 minute')" --json | jq -r .agent.id)
expired "$PAST"
[ "$(starts "$PAST")" = 0 ] || fail "an already-expired agent was launched"
[ "$(retired_count)" = 3 ] || fail "expiration affected another agent"
say "PASS: expiration closes task workers, preserves permanent agents, and survives offline restart"
