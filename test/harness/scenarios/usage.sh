#!/usr/bin/env bash
# Token usage (report.usage → GET /v1/usage): the node reads each agent's own session files, where the fake
# agents write the same usage lines at every start (test/harness/bin/fake-agent), and the server shows the
# totals per role, name and model: omp main, helper and advisor with the files' own cost; Claude Code with
# one response written as three lines counted once, a sidechain as subagent, priced from node.toml, in a
# CLAUDE_CONFIG_DIR from the profile; an omp agent that reports no session found by its folder. More
# passes do not count anything twice.
set -euo pipefail
. /rostr/test/harness/lib.sh

say "setup: a price for fake-sonnet, a claude profile with its own config dir; three agents"
setup personal
cat >>"$HOME/.config/rostr/node.toml" <<'EOF'

[profiles.clw]
argv = ["cl"]
env = { CLAUDE_CONFIG_DIR = "~/.claude-work" }

[usage.prices."fake-sonnet"]
input = 3.0
output = 15.0
cache_read = 0.3
cache_write = 3.75
EOF
O=$(agent u-omp omp omp "$TMP/agents/u-omp")
C=$(agent u-claude claude clw "$TMP/agents/u_claude.v2")   # '_' and '.' become '-' in claude's folder name
Q=$(agent u-quiet omp omp-silent "$TMP/agents/u-quiet")    # no herdr integration: no session ref
herdr_start
for a in u-omp u-claude u-quiet; do wait_for "$a running" 30 herdr agent get $a; done
for id in $O $C; do wait_for "session of $id recorded" 40 session_recorded "$id"; done
[ -n "$(ls "$HOME"/.claude-work/projects/*/*.jsonl)" ] || fail "fake claude did not write into CLAUDE_CONFIG_DIR"

# <agent> <role> <name|null> <model> → "input output cache_read cache_write reasoning cost cost_complete"
row() {
  api GET "/v1/usage?agent=$1&by=role,name,model" | jq -r --arg r "$2" --arg n "$3" --arg m "$4" \
    '.rows[] | select(.role==$r and (.name // "null")==$n and .model==$m) | "\(.input) \(.output) \(.cache_read) \(.cache_write) \(.reasoning) \(.cost) \(.cost_complete)"'
}
check() {
  wait_eq "u-omp main" 40 "300 50 3000 50 5 0.03 true" row "$O" main null fake-opus
  wait_eq "u-omp helper" 10 "7 3 0 0 0 0.001 true" row "$O" helper title fake-haiku
  wait_eq "u-omp advisor" 10 "40 4 0 0 2 0.004 true" row "$O" advisor scribe fake-gpt
  # 3 + 2 fresh input, 30 + 5 output (the three-line response once, at its last count), priced from node.toml
  wait_eq "u-claude main" 40 "5 35 500 100 0 0.001065 true" row "$C" main null fake-sonnet
  wait_eq "u-claude subagent" 10 "1 1 0 0 0 0 false" row "$C" subagent null fake-haiku   # no price: cost unknown
  wait_eq "u-quiet main, found by folder" 40 "300 50 3000 50 5 0.03 true" row "$Q" main null fake-opus
  wait_eq "u-quiet advisor" 10 "40 4 0 0 2 0.004 true" row "$Q" advisor scribe fake-gpt
  for id in "$O" "$C" "$Q"; do
    session=$(api GET "/v1/usage?agent=$id&by=session" | jq -er '.rows[0].session')
    api GET "/v1/agents/$id" | jq -e --arg s "$session" '.agent.current_session == $s' >/dev/null \
      || fail "agent $id did not identify its usage session"
  done
  api GET "/v1/agents/$Q" | jq -e '.agent.session_id == null' >/dev/null || fail "usage guess became a resume target"
}

say "1. /v1/usage per role, name and model"
check
api GET "/v1/usage?agent=$C" | jq -e '.rows | length == 1 and .[0].agent == "u-claude" and .[0].cost_complete == false' >/dev/null \
  || fail "u-claude by agent: $(api GET "/v1/usage?agent=$C")"

say "2. more passes count nothing twice"
for _ in 1 2 3; do herdr plugin action invoke reconcile --plugin rostr >/dev/null; sleep 2; done
check

say "3. reported inference comes from the bound main session, not helpers or guessed files"
inference_matches() { api GET "/v1/agents/$1" | jq -e "$2" >/dev/null; }
wait_for "OMP primary model and auto effort" 40 inference_matches "$O" '.agent.inference | .model.id == "fake-opus" and .model.provider == "harness" and .effort.configured == "auto" and .effort.level == "high"'
wait_for "Claude response model and explicit effort" 40 inference_matches "$C" '.agent.inference | .model.id == "fake-sonnet" and .effort.level == "medium" and .effort.configured == null'
api GET "/v1/agents/$Q" | jq -e '.agent.inference == null' >/dev/null || fail "guessed inference without a live session reference"

say PASS
