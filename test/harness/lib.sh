# shellcheck shell=bash
# rostr test harness library, sourced by test/harness/scenarios/*.sh inside the rostr-harness container
# (test/harness/run). The container is one throwaway computer: a rostr server on :8791, this container
# as one rostr node, and herdr's default session with the rostr plugin linked, so herdr's startup hook
# starts rostr-node exactly as on a real computer. Agents are test/harness/bin/fake-agent (as `omp`, and
# as `claude` behind the `cl` wrapper); the Buzz bridge is test/harness/bin/bridge. Nothing here can
# reach the host's herdr, agents, Buzz relay or systemd.

ROOT=/rostr
PORT=8791
URL=http://127.0.0.1:$PORT
TMP=${TMP:-$(mktemp -d)}
export ROSTR_DB=$TMP/rostr.db
STATE=$HOME/.local/state/herdr/plugins/rostr   # herdr's state dir for the rostr plugin: the loop's files
MARKS=$HOME/.local/state/herdr/plugins/herdr-buzz # herdr's state dir for herdr-buzz: the fake bridge's records, calls.log
FAKE=$HOME/.fake-agent                         # fake agents' session files and launches.log
OWNER='' NODE_ID='' SRV='' HERDR_PID=''
# Harness knobs (README Development): herdr inherits these and passes them to the rostr-node it starts. A pass at
# least every 5 s instead of 10 s, a 5 s hold instead of 20 s, detection polled every 0.5 s instead of 3 s, and a
# start that waits 3 s instead of 15 s for the server's desired state before using the cached one.
# Scenario waits are written in PASS_S and HOLD_S, so they keep their meaning at any value.
export ROSTR_IDLE_PASS_MS=5000 ROSTR_HOLD_MS=5000 ROSTR_DETECT_POLL_MS=500 ROSTR_DESIRED_WAIT_MS=3000
PASS_S=$((ROSTR_IDLE_PASS_MS / 1000)) HOLD_S=$((ROSTR_HOLD_MS / 1000))
settle() { sleep "$PASS_S"; } # before checking that something did NOT happen: as long as the idle pass's interval

# Each step line carries the seconds the previous step took, so slow steps stand out in the output.
say() { local now=$SECONDS; echo "== [+$((now - ${_SAY_AT:-0}))s] $*"; _SAY_AT=$now; }
logs() {
  echo "--- loop.log"; tail -n 60 "$STATE/loop.log" 2>/dev/null || true
  for f in "$STATE"/sessions/*/loop.log "$TMP"/*.node.log; do if [ -e "$f" ]; then echo "--- $f"; tail -n 60 "$f"; fi; done
  echo "--- server.log"; tail -n 30 "$TMP/server.log" 2>/dev/null || true
  echo "--- herdr.log"; tail -n 20 "$TMP/herdr.log" 2>/dev/null || true
  echo "--- launches.log"; cat "$FAKE/launches.log" 2>/dev/null || true
}
fail() { echo "FAIL: $*"; logs; exit 1; }
# Any other failing command in a scenario stops it with the same logs, inside these functions too (-E).
set -E
trap 'fail "unexpected failure at line $LINENO: $BASH_COMMAND"' ERR
wait_for() { # <what> <seconds> <command…>: poll every 0.5 s until the command succeeds
  local what=$1 secs=$2; shift 2
  for _ in $(seq $((secs * 2))); do "$@" >/dev/null 2>&1 && return 0; sleep 0.5; done
  fail "$what (not within ${secs}s)"
}
wait_eq() { # <what> <seconds> <expected> <command…>: poll until the command prints exactly <expected>
  local what=$1 secs=$2 want=$3; shift 3
  for _ in $(seq $((secs * 2))); do [ "$("$@" 2>/dev/null || true)" = "$want" ] && return 0; sleep 0.5; done
  fail "$what: wanted '$want', got '$("$@" 2>/dev/null || true)'"
}

api() { # <method> <path> [json]
  curl -sSf -X "$1" "$URL$2" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' ${3:+--data "$3"}
}
server_start() {
  HOST=127.0.0.1 PORT=$PORT node "$ROOT/server/index.js" >>"$TMP/server.log" 2>&1 &
  SRV=$!
  wait_for "rostr server up" 10 curl -sf "$URL/health"
}
server_stop() { kill "$SRV"; wait "$SRV" 2>/dev/null || true; SRV=''; }

herdr_start() {
  herdr server </dev/null >>"$TMP/herdr.log" 2>&1 &
  HERDR_PID=$!
  wait_for "herdr up" 30 herdr workspace list
}
herdr_kill() { # the server dies as in an OOM kill; its panes and agents die with it
  kill -KILL "$HERDR_PID"; wait "$HERDR_PID" 2>/dev/null || true; HERDR_PID=''
  # In production every bridge runs in a scope with BindsTo= the herdr server's unit and stops with it;
  # the container has no systemd, so stop the stand-in bridges the way systemd would.
  pkill -f '^herdr-buzz ' || true
}
herdr_stop() { herdr server stop >/dev/null; wait "$HERDR_PID" 2>/dev/null || true; HERDR_PID=''; pkill -f '^herdr-buzz ' || true; }

server_init() { # a new rostr server with its owner and two spaces
  OWNER=$(ROSTR_SPACES='personal:Personal,other:Other' node "$ROOT/server/index.js" init --owner harness | jq -r .token)
  server_start
}
setup() { # [accepted space…] (default: personal)
  local spaces; spaces=$(printf '"%s",' "${@:-personal}"); spaces="[${spaces%,}]"
  server_init
  local node; node=$(api POST /v1/nodes '{"name":"harness"}')
  NODE_ID=$(jq -r .id <<<"$node")
  mkdir -p "$HOME/.config/rostr" "$HOME/.config/herdr" "$HOME/.config/buzz-acp/agents" "$MARKS"
  cat >"$HOME/.config/rostr/node.toml" <<EOF
token_file = "~/.config/rostr/node.token"
accepted_spaces = $spaces

[host]
type = "herdr"

[profiles.omp]
argv = ["omp"]
[profiles.omp-silent]
argv = ["omp"]
env = { FAKE_AGENT_SILENT = "1" }   # no herdr integration: never reports a session
[profiles.cl]
argv = ["cl"]

[channels.buzz]
bridge = "$ROOT/test/harness/bin/bridge"
identities = "$HOME/.config/buzz-acp/agents"
scope = false
EOF
  node "$ROOT/bin/rostr-node" enroll "$URL" "$NODE_ID" "$(jq -r .token <<<"$node")" >/dev/null
  printf '[session]\nresume_agents_on_restore = false\n' >"$HOME/.config/herdr/config.toml"
  herdr plugin link "$ROOT/herdr-plugin" >/dev/null
}
identity() { echo "BUZZ_CHANNEL=chan-$1" >"$HOME/.config/buzz-acp/agents/$1.env"; } # <name>: a pinned Buzz identity
host_keys() { # <toml line>…: more keys for the [host] table of node.toml
  local file=$HOME/.config/rostr/node.toml
  printf '%s\n' "$@" >"$TMP/host-keys"
  awk -v keys="$TMP/host-keys" '{ print } /^\[host\]$/ { while ((getline line < keys) > 0) print line }' "$file" >"$file.new" && mv "$file.new" "$file"
}

agent() { # <name> <kind> <profile> <cwd> [space] [extra JSON fields] → prints the new agent id
  mkdir -p "$4"
  api POST /v1/agents "{\"space\":\"${5:-personal}\",\"name\":\"$1\",\"kind\":\"$2\",\"node\":\"$NODE_ID\",\"profile\":\"$3\",\"cwd\":\"$4\"${6:+,$6}}" | jq -r .agent.id
}
agent_field() { api GET "/v1/agents/$1" | jq -r ".agent.$2"; }           # <agent> <field>
contact_pane() { api GET "/v1/agents/$1/contact?type=herdr-pane" | jq -r '.channels[] | select(.type=="herdr-pane" and .state=="ok") | .config.pane_id'; }
channel_field() { api GET "/v1/agents/$1/contact" | jq -r --arg id "$2" ".channels[] | select(.id==\$id) | $3"; } # <agent> <channel> <jq>
events() { api GET "/v1/events?agent=$1"; }
count_events() { events "$1" | jq --arg t "$2" '[.events[] | select(.type==$t)] | length'; }
has_event() { events "$1" | jq -e --arg t "$2" 'any(.events[]; .type==$t)'; }
pane_of() { herdr agent get "$1" | jq -r .result.agent.pane_id; }        # <herdr name>
label_of() { herdr workspace list | jq -r --arg w "$1" '.result.workspaces[] | select(.workspace_id==$w) | .label'; }
launch_line() { grep "^$1 " "$FAKE/launches.log" | tail -1 | cut -d' ' -f2-; } # <pane>: the last argv started there
process_info() { herdr pane process-info --pane "$1" | jq -r ".result.process_info.$2"; } # <pane> <field>
quit_agent() { kill -TERM -- "-$(process_info "$1" foreground_process_group_id)"; } # <pane>: the agent quits; its shell and pane stay
pane_die() { kill -KILL "$(process_info "$1" shell_pid)"; } # <pane>: its shell dies as in a crash: herdr announces pane.exited, removes the pane
retired_count() { api GET '/v1/events?since=0&limit=1000' | jq '[.events[] | select(.type=="agent_retired")] | length'; }
starts() { events "$1" | jq '[.events[] | select(.type=="launched" or .type=="resumed")] | length'; } # <agent>: launches
session_file() { agent_field "$1" session_id; }                          # omp session refs are file paths
session_recorded() { [ "$(agent_field "$1" session_id)" != null ]; }     # <agent>: the node has reported its session
mark_of() { echo "$MARKS/${1//:/_}"; }   # the fake bridge's own record: harness bookkeeping, rostr never reads it
bridge_pid() { cat "$(mark_of "$1")" 2>/dev/null; }
bridge_state() { { HERDR_PLUGIN_STATE_DIR=$MARKS bridge status "$1" 2>/dev/null || true; } | sed -n 1p; } # <pane>: line 1 of `bridge status`
bridge_on() { # <pane>: the mark holds a live process whose argv names herdr-buzz and that pane
  local pid; pid=$(bridge_pid "$1") && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
    tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q "herdr-buzz .* $1 "
}
loop_pid() { jq -r .pid "$STATE/loop.pid" 2>/dev/null || true; }
loop_running() { local p; p=$(loop_pid); [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
health() { curl -sf "$URL/health"; }
