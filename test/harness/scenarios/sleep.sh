#!/usr/bin/env bash
# Exercise sleep policy, process replacement and wake delivery with real herdr and a fake omp.
set -euo pipefail
. /rostr/test/harness/lib.sh

cli() { ROSTR_URL=$URL ROSTR_TOKEN=$OWNER node "$ROOT/bin/rostr" "$@"; }
set_sleep_after() {
  cli sleep-after "$1" >/dev/null
  cli sleep-after --json | jq -e --arg value "$1" '.sleep_after == (if $value == "off" then null else $value end)' >/dev/null
}
foreground_pid() {
  herdr pane process-info --pane "$1" | jq -er --arg process "$2" '
    .result.process_info.foreground_processes[] | select(.name == $process or .argv[0] == $process or .argv[1] == $process) | .pid'
}
screen_pid() { foreground_pid "$1" "$ROOT/node/sleep-screen.js"; }
sleep_screen_at() {
  screen_pid "$1" >/dev/null &&
    herdr pane wait-output "$1" --source visible --match "sleeper is asleep (idle since" --timeout 100 >/dev/null
}
sleeping_pane() {
  local panes pane
  panes=$(herdr pane list | jq -r '.result.panes[].pane_id') || return
  for pane in $panes; do
    if sleep_screen_at "$pane"; then echo "$pane"; return; fi
  done
  return 1
}
focus_of() { herdr agent get "$1" | jq -r .result.agent.focused; }
reason_event() {
  events "$1" | jq -e --arg type "$2" --arg reason "$3" 'any(.events[]; .type==$type and .data.reason==$reason)' >/dev/null
}
pane_gone() { herdr pane list | jq -e --arg p "$1" 'all(.result.panes[]; .pane_id!=$p)' >/dev/null; }
process_gone() { ! kill -0 "$1" 2>/dev/null; }
restart_loop() {
  local old; old=$(loop_pid)
  kill "$old"
  wait_for "old client stopped" 10 process_gone "$old"
  herdr plugin action invoke reconcile --plugin rostr >/dev/null
  wait_for "new client running" 15 loop_running
}
send_message() {
  # One pane action keeps the pasted text and Enter ordered, including embedded newlines.
  node - "$ROOT" "$1" "$2" <<'JS'
const net = require('node:net');
const [root, pane_id, text] = process.argv.slice(2);
const { socketPathFor } = require(`${root}/node/herdr`);
const socket = net.createConnection(socketPathFor('default'));
const lines = require('node:readline').createInterface({ input: socket });
socket.setTimeout(5000, () => socket.destroy(new Error('pane input timed out')));
socket.on('connect', () => socket.write(`${JSON.stringify({
  id: 'sleep-harness', method: 'pane.send_input', params: { pane_id, text, keys: ['enter'] },
})}\n`));
lines.once('line', (line) => {
  const reply = JSON.parse(line);
  if (!reply.result) throw new Error(line);
  socket.destroy();
});
JS
}
first_message() {
  tail -n "+$((1 + $1))" "$SESSION" | jq -cs '[.[] | select(.type == "message")] | first'
}
prompt_matches() {
  first_message "$1" | jq -e --arg prompt "$2" '.message | .role == "user" and .content == $prompt' >/dev/null
}

say "setup: an idle sleeper, focused idle, working, blocked, and never-sleep agents"
setup personal
cat >>"$HOME/.config/rostr/node.toml" <<'TOML'

[profiles.working]
argv = ["omp"]
env = { FAKE_AGENT_STATE = "working" }

[profiles.blocked]
argv = ["omp"]
env = { FAKE_AGENT_STATE = "blocked" }
TOML
SLEEPER=$(agent sleeper omp omp "$TMP/agents/sleeper" personal '"relaunch_on_exit":false,"workspace_label":"sleep-test"')
FOCUSED=$(agent focused omp omp "$TMP/agents/focused")
WORKING=$(agent working omp working "$TMP/agents/working")
BLOCKED=$(agent blocked omp blocked "$TMP/agents/blocked")
NEVER=$(agent never omp omp "$TMP/agents/never")
cli sleep-after --json | jq -e 'has("sleep_after") and .sleep_after == null' >/dev/null
cli agent edit "$SLEEPER" --sleep-after 2s >/dev/null
cli agent edit "$NEVER" --sleep-after never >/dev/null
herdr_start
for name in sleeper focused working blocked never; do wait_for "$name started" 30 herdr agent get "$name"; done
wait_eq "working agent status" 15 working agent_field "$WORKING" status
wait_eq "blocked agent status" 15 blocked agent_field "$BLOCKED" status
wait_for "sleeper's session recorded" 15 session_recorded "$SLEEPER"
herdr agent focus focused >/dev/null
wait_eq "focused pane" 10 true focus_of focused
for name in sleeper working blocked never; do wait_eq "$name unfocused" 10 false focus_of "$name"; done
PANE=$(pane_of sleeper)
TERMINAL=$(herdr pane get "$PANE" | jq -er .result.pane.terminal_id)
OMP_PID=$(foreground_pid "$PANE" omp)
SESSION=$(session_file "$SLEEPER")
LINES=$(wc -l <"$SESSION")

say "1. idle unfocused omp sleeps; working, blocked, focused and never are untouched"
set_sleep_after 3s
wait_eq "persisted asleep status" 30 asleep agent_field "$SLEEPER" status
wait_for "sleep screen replaces omp in the same pane" 30 sleep_screen_at "$PANE"
wait_for "sleep ended the omp process" 10 process_gone "$OMP_PID"
[ "$(herdr pane get "$PANE" | jq -er .result.pane.terminal_id)" = "$TERMINAL" ] || fail "sleep replaced the terminal"
[ "$(label_of "${PANE%:*}")" = sleep-test ] || fail "sleep changed the workspace's label"
ASLEEP_AT=$(agent_field "$SLEEPER" asleep_at)
cli agent show "$SLEEPER" --json | jq -e '
  .agent | .asleep_at != null and .idle_since != null and .sleep_reason == "idle 2s" and .retired_at == null' >/dev/null
cli agents --status asleep --json | jq -e --arg id "$SLEEPER" '.agents | map(.id) == [$id]' >/dev/null
reason_event "$SLEEPER" slept 'idle 2s'
settle
for name in focused working blocked never; do
  herdr agent get "$name" >/dev/null || fail "$name stopped running"
  [ "$(count_events "$name" slept)" = 0 ] || fail "$name was put to sleep"
done

say "2. restarting the client and then herdr keeps the agent asleep"
SCREEN_PID=$(screen_pid "$PANE")
restart_loop
settle
wait_eq "client restart kept the screen process" 15 "$SCREEN_PID" screen_pid "$PANE"
herdr_stop
herdr_start
wait_for "herdr restart restored a sleep screen" 40 sleeping_pane
PANE=$(sleeping_pane)
[ "$(agent_field "$SLEEPER" asleep_at)" = "$ASLEEP_AT" ] || fail "restart changed the sleep timestamp"
[ "$(wc -l <"$SESSION")" = "$LINES" ] || fail "restart ran omp instead of just restoring the sleep screen"
wait_for "focused guard restored" 30 herdr agent get focused
herdr agent focus focused >/dev/null

say "3. off disables even an explicit duration and leaves an existing sleeper alone"
set_sleep_after off
wait_for "never-sleep guard restored" 30 herdr agent get never
wait_eq "override test pane is unfocused" 10 false focus_of never
NEVER_PANE=$(pane_of never)
NEVER_PID=$(foreground_pid "$NEVER_PANE" omp)
cli agent edit "$NEVER" --sleep-after 1s >/dev/null
settle
[ "$(foreground_pid "$NEVER_PANE" omp)" = "$NEVER_PID" ] || fail "override slept while the global setting was off"
[ "$(count_events "$NEVER" slept)" = 0 ] || fail "override was counted as sleep while off"
[ "$(agent_field "$SLEEPER" asleep_at)" = "$ASLEEP_AT" ] || fail "turning off sleep woke an existing sleeper"
cli agent edit "$NEVER" --sleep-after never >/dev/null

say "4. with the server unreachable, pasted multiline input execs omp and reaches its original session"
SCREEN_PID=$(screen_pid "$PANE")
PROMPT=$'--first line\nsecond line with a quote: \' and $HOME\nthird line: ☃'
server_stop
SENT_MS=$(date +%s%3N)
send_message "$PANE" "$PROMPT"
wait_for "resumed session has the exact prompt as its first new message" 15 prompt_matches "$LINES" "$PROMPT"
wait_eq "omp replaced the screen in the same PID" 15 "$SCREEN_PID" foreground_pid "$PANE" omp
PROMPT_TIME=$(first_message "$LINES" | jq -er .timestamp)
echo "   fake-agent recorded the first prompt $(( $(date -d "$PROMPT_TIME" +%s%3N) - SENT_MS )) ms after submitting input (includes the screen's 1 s quiet period)"
server_start
wait_for "input wake event delivered after reconnect" 30 reason_event "$SLEEPER" woke input
wait_eq "input wake clears the asleep timestamp" 15 null agent_field "$SLEEPER" asleep_at
cli agent show "$SLEEPER" --json | jq -e '.agent.last_wake_at != null' >/dev/null
wait_eq "reconnected agent kept the original session" 15 "$SESSION" session_file "$SLEEPER"
wait_eq "resumed agent kept its pane and name" 15 "$PANE" pane_of sleeper
[ "$(count_events "$SLEEPER" woke)" = 1 ] || fail "input wake was counted more than once"

say "5. a default-policy sleeper wakes via CLI with no prompt"
cli agent edit "$SLEEPER" --sleep-after default >/dev/null
[ "$(agent_field "$SLEEPER" sleep_after)" = null ] || fail "default did not clear the override"
set_sleep_after 2s
wait_eq "sleeper sleeps again under default policy" 30 asleep agent_field "$SLEEPER" status
wait_for "second sleep screen" 30 sleep_screen_at "$PANE"
SCREEN_PID=$(screen_pid "$PANE")
LINES=$(wc -l <"$SESSION")
set_sleep_after off
cli agent wake "$SLEEPER" --json | jq -e '.agent.asleep_at == null' >/dev/null
wait_for "operator wake event" 30 reason_event "$SLEEPER" woke operator
wait_for "operator resumed omp in the same pane" 30 foreground_pid "$PANE" omp
wait_eq "operator wake restored the agent's name" 15 "$PANE" pane_of sleeper
wait_for "operator wake ended the sleep screen" 10 process_gone "$SCREEN_PID"
first_message "$LINES" | jq -e '.message.role == "assistant"' >/dev/null || fail "operator wake submitted an unsolicited prompt"

say "6. expiry closes an asleep pane and retires the agent"
set_sleep_after 2s
wait_eq "sleeper sleeps before expiry" 30 asleep agent_field "$SLEEPER" status
wait_for "sleep screen running before expiry" 30 sleep_screen_at "$PANE"
SCREEN_PID=$(screen_pid "$PANE")
cli agent edit "$SLEEPER" --expires "$(date -u -d '+2 seconds' +%Y-%m-%dT%H:%M:%S.000Z)" >/dev/null
wait_for "expired sleep pane closed" 30 pane_gone "$PANE"
wait_for "expiry ended the sleep screen" 10 process_gone "$SCREEN_PID"
wait_eq "expired sleeper retired" 30 retired agent_field "$SLEEPER" status
reason_event "$SLEEPER" agent_retired expired
[ "$(count_events "$SLEEPER" slept)" = 3 ] || fail "unexpected sleep event count"
[ "$(count_events "$SLEEPER" agent_retired)" = 1 ] || fail "unexpected retirement event count"
say "PASS: sleep guards, both restarts, offline same-PID resume, CLI wake, off and expiry"
