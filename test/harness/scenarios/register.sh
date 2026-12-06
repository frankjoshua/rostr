#!/usr/bin/env bash
# Registering what the node sees ([register] in node.toml): an agent started in a herdr linked worktree labelled
# CTO-<n> is registered as CTO-<n>, reporting to the agent CTO; it is relaunched after a herdr kill like any agent;
# a link set by hand is never overwritten (a null one is filled in); `herdr worktree remove` retires it and it is
# not relaunched. With repo = true, a worktree whose label names no agent reports to the agent in the repo's main
# checkout, and two agents in one worktree are both registered (name, name-2). An agent started by hand in a plain
# folder is registered in register.space, reporting to no one; two agents without sessions in one folder are both
# registered, once each.
set -euo pipefail
. /rostr/test/harness/lib.sh

say "setup: a manager CTO, an agent ops, a git repo with an agent lead in its main checkout, [register] in node.toml"
setup personal
host_keys "label = '^([A-Za-z][A-Za-z_]*)-[0-9]+\$'" 'repo = true'   # how this herdr tells whose worker a worktree's agent is
cat >>"$HOME/.config/rostr/node.toml" <<'EOF'

[register]
space = "personal"
profiles = { omp = "omp", claude = "cl" }
EOF
MGR=$(agent CTO omp omp "$TMP/agents/CTO")
OPS=$(agent ops omp omp "$TMP/agents/ops")
git config --global user.email harness@example.net
git config --global user.name harness
REPO=$TMP/repo
mkdir -p "$REPO" && git -C "$REPO" init -q && git -C "$REPO" commit -q --allow-empty -m init
LEAD=$(agent lead omp omp "$REPO")
herdr_start
for a in cto ops lead; do wait_for "$a running" 30 herdr agent get $a; done

reports_to() { agent_field "$1" reports_to.agent_id; }   # <agent>: the agent it reports to, or null
names_like() { api GET /v1/agents | jq -r --arg n "$1" '[.agents[] | select(.name | ascii_downcase | startswith($n))] | length'; }
node_links() { events "$1" | jq '[.events[] | select(.type=="reports_to_changed" and .data.by=="node")] | length'; }
worktree() { # <label> <branch> → prints "<root pane> <checkout path>"
  herdr worktree create --cwd "$REPO" --branch "$2" --label "$1" --no-focus | jq -r '.result.root_pane | "\(.pane_id) \(.cwd)"'
}

say "1. an agent started by hand in worktree CTO-7 is registered as CTO-7, reporting to CTO"
read -r P7 D7 < <(worktree CTO-7 w7)
herdr pane run "$P7" omp >/dev/null
wait_eq "CTO-7 registered in its worktree" 30 "$D7" agent_field CTO-7 cwd
W7=$(agent_field CTO-7 id)
[ "$(reports_to "$W7")" = "$MGR" ] || fail "CTO-7 reports to $(agent_field "$W7" reports_to)"
api GET "/v1/agents/$W7" | jq -e '.agent | .kind=="omp" and .profile=="omp" and .space_slug=="personal" and .workspace_label=="CTO-7"' >/dev/null \
  || fail "CTO-7 row: $(api GET "/v1/agents/$W7" | jq -c .agent)"
events "$W7" | jq -e --arg p "$P7" 'any(.events[]; .type=="adopted" and .data.reason=="worktree" and .data.by=="node" and .data.instance_id==$p)' >/dev/null \
  || fail "no adopted event with reason worktree"
[ "$(node_links "$W7")" = 1 ] || fail "CTO-7: expected one reports_to_changed by the node"
wait_eq "CTO-7 bound to its pane" 30 "$P7" contact_pane "$W7"
wait_for "the node named it cto-7 in herdr" 30 herdr agent get cto-7
[ "$(grep -c "^$P7 " "$FAKE/launches.log")" = 1 ] || fail "the worker's pane was launched into: $(grep "^$P7 " "$FAKE/launches.log")"

say "2. a link set by hand stays; a null one is filled in by the node, once"
read -r P8 D8 < <(worktree CTO-8 w8)
SIDE=$(agent side omp omp "$D8" personal "\"workspace_label\":\"CTO-8\",\"reports_to\":\"$OPS\"")
wait_for "side running" 30 herdr agent get side
wait_eq "side in the CTO-8 worktree" 30 "$D8" bash -c "herdr agent get side | jq -r .result.agent.cwd"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
[ "$(reports_to "$SIDE")" = "$OPS" ] || fail "manual link overwritten: side reports to $(agent_field "$SIDE" reports_to)"
api PATCH "/v1/agents/$SIDE" '{"reports_to":null}' >/dev/null
wait_eq "the node links side to CTO" 30 "$MGR" reports_to "$SIDE"
api PATCH "/v1/agents/$SIDE" "{\"reports_to\":\"$OPS\"}" >/dev/null
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
[ "$(reports_to "$SIDE")" = "$OPS" ] || fail "manual link overwritten after a pass: $(agent_field "$SIDE" reports_to)"
[ "$(node_links "$SIDE")" = 1 ] || fail "side: expected exactly one link by the node"
[ "$(names_like cto-8)" = 0 ] || fail "side's pane was registered as a worker"

say "3. herdr is killed and started again: the worker comes back, still CTO-7 reporting to CTO"
S7=$(agent_field "$W7" session_id)
herdr_kill
herdr_start
wait_for "cto-7 back" 60 herdr agent get cto-7
wait_for "side back" 60 herdr agent get side
P=$(pane_of cto-7)
[ "$(herdr agent get cto-7 | jq -r .result.agent.cwd)" = "$D7" ] || fail "cto-7 back in another folder"
[ "$S7" = null ] || [ "$(launch_line "$P")" = "omp --resume=$S7" ] || fail "cto-7 relaunch: $(launch_line "$P")"
wait_eq "CTO-7 bound to its new pane" 60 "$P" contact_pane "$W7"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
[ "$(names_like cto-7)" = 1 ] || fail "the relaunched worker was registered again: $(api GET /v1/agents | jq -c '[.agents[].name]')"
[ "$(reports_to "$W7")" = "$MGR" ] || fail "CTO-7 lost its manager"
[ "$(reports_to "$SIDE")" = "$OPS" ] || fail "side lost its manual link"

say "4. herdr worktree remove: the worker is retired and not relaunched; its sibling stays"
WS=$(herdr agent get cto-7 | jq -r .result.agent.workspace_id)
herdr worktree remove --workspace "$WS" --force >/dev/null
wait_eq "CTO-7 retired" 30 retired agent_field "$W7" status
events "$W7" | jq -e --arg d "$D7" 'any(.events[]; .type=="agent_retired" and .data.by=="node" and .data.cause=="owner" and .data.reason=="worktree_removed" and .data.path==$d)' >/dev/null \
  || fail "no agent_retired event with reason worktree_removed"
N=$(wc -l <"$FAKE/launches.log")
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
herdr agent get cto-7 >/dev/null 2>&1 && fail "the retired worker was relaunched"
[ "$(wc -l <"$FAKE/launches.log")" = "$N" ] || fail "launched after the removal: $(tail -n +$((N + 1)) "$FAKE/launches.log")"
wait_eq "the removed path is forgotten once no agent is in it" 30 0 jq length "$STATE/removed-paths.json"
herdr agent get side >/dev/null || fail "side went away with CTO-7's worktree"
[ "$(agent_field "$SIDE" status)" != retired ] || fail "side retired"

say "5. repo = true: worktree 'feature' (no label rule match) reports to lead, the agent in the repo's main checkout; its two agents are feature and feature-2"
read -r PF DF < <(worktree feature wf)
PF2=$(herdr pane split "$PF" --direction right | jq -r .result.pane.pane_id)
herdr pane run "$PF" omp >/dev/null
herdr pane run "$PF2" omp >/dev/null
wait_eq "feature registered in its worktree" 30 "$DF" agent_field feature cwd
wait_eq "feature-2 registered in the same worktree" 30 "$DF" agent_field feature-2 cwd
for n in feature feature-2; do
  test "$(reports_to "$n")" = "$LEAD" || fail "$n reports to $(agent_field "$n" reports_to)"
done
test "$(agent_field feature session_id)" != "$(agent_field feature-2 session_id)" || fail "feature and feature-2 share a session"
bound_panes() { for n in feature feature-2; do contact_pane "$n"; done | sort | paste -sd' '; }
wait_eq "each bound to its own pane" 30 "$(printf '%s\n' "$PF" "$PF2" | sort | paste -sd' ')" bound_panes
herdr plugin action invoke reconcile --plugin rostr >/dev/null
settle
test "$(names_like feature)" = 2 || fail "registered again: $(api GET /v1/agents | jq -c '[.agents[].name]')"

say "6. an agent started by hand in a plain folder is registered in personal as its workspace label, reporting to no one"
mkdir -p "$TMP/plain/notes" "$TMP/plain/duo"
PN=$(herdr workspace create --cwd "$TMP/plain/notes" --label notes --no-focus | jq -r .result.root_pane.pane_id)
herdr pane run "$PN" omp >/dev/null
wait_eq "notes registered" 30 "$TMP/plain/notes" agent_field notes cwd
NOTES=$(agent_field notes id)
api GET "/v1/agents/$NOTES" | jq -e '.agent | .space_slug=="personal" and .reports_to==null and .kind=="omp" and .profile=="omp" and .workspace_label=="notes"' >/dev/null \
  || fail "notes row: $(api GET "/v1/agents/$NOTES" | jq -c .agent)"
events "$NOTES" | jq -e --arg p "$PN" 'any(.events[]; .type=="adopted" and .data.reason=="seen" and .data.by=="node" and .data.instance_id==$p)' >/dev/null \
  || fail "no adopted event with reason seen"
[ "$(count_events "$NOTES" reports_to_changed)" = 0 ] || fail "notes got a reports_to"
wait_eq "notes bound to its pane" 30 "$PN" contact_pane "$NOTES"
[ "$(grep -c "^$PN " "$FAKE/launches.log")" = 1 ] || fail "the registered pane was launched into: $(grep "^$PN " "$FAKE/launches.log")"

say "7. two agents without a session in one folder: both registered, once each (duo, duo-2)"
PD1=$(herdr workspace create --cwd "$TMP/plain/duo" --label duo --no-focus | jq -r .result.root_pane.pane_id)
PD2=$(herdr pane split "$PD1" --direction right --cwd "$TMP/plain/duo" --no-focus | jq -r .result.pane.pane_id)
herdr pane run "$PD1" "FAKE_AGENT_SILENT=1 omp" >/dev/null
herdr pane run "$PD2" "FAKE_AGENT_SILENT=1 omp" >/dev/null
wait_eq "duo registered" 30 "$TMP/plain/duo" agent_field duo cwd
wait_eq "duo-2 registered" 30 "$TMP/plain/duo" agent_field duo-2 cwd
for n in duo duo-2; do [ "$(agent_field "$n" session_id)" = null ] || fail "$n has a session"; done
duo_panes() { for n in duo duo-2; do contact_pane "$n"; done | sort | paste -sd' '; }
wait_eq "each bound to its own pane" 30 "$(printf '%s\n' "$PD1" "$PD2" | sort | paste -sd' ')" duo_panes
for _ in 1 2 3; do herdr plugin action invoke reconcile --plugin rostr >/dev/null; sleep 3; done
test "$(names_like duo)" = 2 || fail "registered again: $(api GET /v1/agents | jq -c '[.agents[].name]')"
[ "$(grep -c "^$PD1 \|^$PD2 " "$FAKE/launches.log")" = 2 ] || fail "duo panes launched into: $(grep "^$PD1 \|^$PD2 " "$FAKE/launches.log")"

say "8. notes retired through the API while it runs: its pane is left alone and not registered again"
api POST "/v1/agents/$NOTES/retire" >/dev/null
for _ in 1 2 3; do herdr plugin action invoke reconcile --plugin rostr >/dev/null; sleep 3; done
[ "$(names_like notes)" = 0 ] || fail "notes registered again after its retire: $(api GET /v1/agents | jq -c '[.agents[].name]')"
herdr agent list | jq -e --arg p "$PN" 'any(.result.agents[]; .pane_id==$p)' >/dev/null || fail "the retired agent's pane was touched"

say PASS
