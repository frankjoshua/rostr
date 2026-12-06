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
contact() { api GET "/v1/agents/$SLEEPER/contact?type=herdr-pane"; }
sleep_contact_at() {
  contact | jq -e --arg pane "$1" '
    .status == "asleep" and any(.channels[]; .state == "ok" and
      (.display.commands.send_text // [] | index($pane)) != null and
      (.display.commands.submit // [] | index($pane)) != null)' >/dev/null
}
no_raw_commands() {
  jq -e 'all(.channels[]; .display.commands.send_text == null and .display.commands.submit == null)' >/dev/null
}
node_connected() { api GET "/v1/nodes/$NODE_ID" | jq -r .node.connected; }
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
const { socketPathFor } = require(`${root}/node/hosts/herdr/cli`);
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

say "setup: an idle sleeper and focus, state, policy, job, Buzz and resume guards"
setup personal
cat >>"$HOME/.config/rostr/node.toml" <<'TOML'

[profiles.delayed]
argv = ["omp"]
env = { FAKE_AGENT_HOLD_TERM = "1" }

[profiles.jobbed]
argv = ["omp"]
env = { FAKE_AGENT_BACKGROUND = "1" }

[profiles.sessionless]
argv = ["omp"]
env = { FAKE_AGENT_NO_SESSION = "1" }

[profiles.working]
argv = ["omp"]
env = { FAKE_AGENT_STATE = "working" }

[profiles.blocked]
argv = ["omp"]
env = { FAKE_AGENT_STATE = "blocked" }
TOML
SLEEPER_DIR=$TMP/agents/sleeper
SLEEPER=$(agent sleeper omp delayed "$SLEEPER_DIR" personal '"relaunch_on_exit":false,"workspace_label":"sleep-test"')
FOCUSED=$(agent focused omp omp "$TMP/agents/focused")
WORKING=$(agent working omp working "$TMP/agents/working")
BLOCKED=$(agent blocked omp blocked "$TMP/agents/blocked")
NEVER=$(agent never omp omp "$TMP/agents/never")
JOB_DIR=$TMP/agents/jobbed
JOBBED=$(agent jobbed omp jobbed "$JOB_DIR")
BUZZ=$(agent buzzed omp omp "$TMP/agents/buzzed")
NO_RESUME=$(agent no-resume omp omp "$TMP/agents/no-resume" personal '"resume":false')
NO_SESSION=$(agent no-session omp sessionless "$TMP/agents/no-session")
identity buzzed
api POST "/v1/agents/$BUZZ/channels" '{"type":"buzz","config":{"identity":"buzzed"}}' >/dev/null
cli sleep-after --json | jq -e 'has("sleep_after") and .sleep_after == null' >/dev/null
cli agent edit "$SLEEPER" --sleep-after 2s >/dev/null
cli agent edit "$NEVER" --sleep-after never >/dev/null
herdr_start
for name in sleeper focused working blocked never jobbed buzzed no-resume no-session; do
  wait_for "$name started" 30 herdr agent get "$name"
done
wait_eq "working agent status" 15 working agent_field "$WORKING" status
wait_eq "blocked agent status" 15 blocked agent_field "$BLOCKED" status
for id in "$SLEEPER" "$JOBBED" "$BUZZ" "$NO_RESUME"; do
  wait_for "$id session recorded" 15 session_recorded "$id"
  wait_eq "$id idle" 15 idle agent_field "$id" status
done
wait_eq "sessionless omp reports idle" 15 idle agent_field "$NO_SESSION" status
[ "$(agent_field "$NO_SESSION" session_id)" = null ] || fail "sessionless omp reported a session"
BUZZ_PANE=$(pane_of buzzed)
wait_for "Buzz bridge running" 20 bridge_on "$BUZZ_PANE"
BUZZ_PID=$(bridge_pid "$BUZZ_PANE")
herdr agent focus focused >/dev/null
wait_eq "focused pane" 10 true focus_of focused
for name in sleeper working blocked never jobbed buzzed no-resume no-session; do
  wait_eq "$name unfocused" 10 false focus_of "$name"
done
PANE=$(pane_of sleeper)
TERMINAL=$(herdr pane get "$PANE" | jq -er .result.pane.terminal_id)
OMP_PID=$(foreground_pid "$PANE" omp)
SESSION=$(session_file "$SLEEPER")
LINES=$(wc -l <"$SESSION")
JOB_PANE=$(pane_of jobbed)
JOB_PID=$(<"$JOB_DIR/.background-pid")
JOB_OMP=$(foreground_pid "$JOB_PANE" omp)
read -r JOB_PARENT JOB_GROUP < <(ps -p "$JOB_PID" -o ppid=,pgid=)
[ "$JOB_PARENT" = "$JOB_OMP" ] && [ "$JOB_GROUP" != "$(process_info "$JOB_PANE" foreground_process_group_id)" ] ||
  fail "background job is not a descendant outside omp's foreground process group"

say "1. recent transcript activity delays sleep; pending sleep is not yet a contactable screen"
settle  # Make the preceding idle report older than the sleeper's 2 s limit.
touch "$SESSION"
ACTIVITY_MS=$(date -r "$SESSION" +%s%3N)
set_sleep_after 3s
wait_for "omp received TERM but is held in the pane" 30 test -f "$SLEEPER_DIR/.term-received"
[ "$(foreground_pid "$PANE" omp)" = "$OMP_PID" ] || fail "omp exited before the TERM gate was released"
[ "$(agent_field "$SLEEPER" status)" = idle ] || fail "pending sleep did not retain the live status"
contact | no_raw_commands || fail "raw pane commands exposed before the sleep screen ran"
touch "$SLEEPER_DIR/.term-release"
wait_eq "persisted asleep status" 30 asleep agent_field "$SLEEPER" status
wait_for "sleep screen replaces omp in the same pane" 30 sleep_screen_at "$PANE"
wait_for "raw contact commands for the verified screen" 15 sleep_contact_at "$PANE"
SLEEP_PID=$(screen_pid "$PANE")
herdr pane send-keys "$PANE" ctrl+d >/dev/null
herdr pane wait-output "$PANE" --source recent-unwrapped --match "Still asleep. Press Enter to wake." --timeout 5000 >/dev/null
[ "$(screen_pid "$PANE")" = "$SLEEP_PID" ] || fail "Ctrl-D let the live sleeper fall through to a shell"
sleep_contact_at "$PANE" || fail "Ctrl-D changed the live sleeper's contact address"
wait_for "sleep ended the omp process" 10 process_gone "$OMP_PID"
[ "$(herdr pane get "$PANE" | jq -er .result.pane.terminal_id)" = "$TERMINAL" ] || fail "sleep replaced the terminal"
[ "$(label_of "${PANE%:*}")" = sleep-test ] || fail "sleep changed the workspace's label"
ASLEEP_AT=$(agent_field "$SLEEPER" asleep_at)
ASLEEP_MS=$(date -d "$ASLEEP_AT" +%s%3N)
IDLE_MS=$(date -d "$(agent_field "$SLEEPER" idle_since)" +%s%3N)
(( IDLE_MS >= ACTIVITY_MS && ASLEEP_MS - ACTIVITY_MS >= 2000 )) ||
  fail "sleep did not honor the recent idle transcript update"
cli agent show "$SLEEPER" --json | jq -e '
  .agent | .asleep_at != null and .idle_since != null and .sleep_reason == "idle 2s" and .retired_at == null' >/dev/null
cli agents --status asleep --json | jq -e --arg id "$SLEEPER" '.agents | map(.id) == [$id]' >/dev/null
reason_event "$SLEEPER" slept 'idle 2s'
say "2. focus, state, policy, jobs, Buzz and resume vetoes keep agents running"
settle
for name in focused working blocked never jobbed buzzed no-resume no-session; do
  herdr agent get "$name" >/dev/null || fail "$name stopped running"
  [ "$(count_events "$name" slept)" = 0 ] || fail "$name was put to sleep"
done
[ "$(foreground_pid "$JOB_PANE" omp)" = "$JOB_OMP" ] && kill -0 "$JOB_PID" ||
  fail "sleep stopped omp or its live background job"
bridge_on "$BUZZ_PANE" && [ "$(bridge_pid "$BUZZ_PANE")" = "$BUZZ_PID" ] ||
  fail "sleep disrupted the configured Buzz bridge"
kill -TERM "$JOB_PID"
wait_for "the background job ended" 10 process_gone "$JOB_PID"
wait_eq "jobbed agent can now sleep" 30 asleep agent_field "$JOBBED" status
wait_for "sleep ended the jobbed omp process" 10 process_gone "$JOB_OMP"
wait_for "jobbed agent installed a sleep screen" 15 screen_pid "$JOB_PANE"
JOB_SCREEN_PID=$(screen_pid "$JOB_PANE")
cli agent edit "$JOBBED" --disable >/dev/null
wait_eq "sleep screen can read that the agent was disabled" 15 false jq -r --arg id "$JOBBED" '.agents[] | select(.id==$id) | .enabled' "$STATE/desired.json"
herdr pane send-keys "$JOB_PANE" ctrl+d >/dev/null
wait_for "disabled screen returned to its shell" 10 process_gone "$JOB_SCREEN_PID"
herdr pane wait-output "$JOB_PANE" --source recent-unwrapped --match "Could not wake jobbed: the agent is disabled." --timeout 2000 >/dev/null
[ "$(count_events "$JOBBED" woke)" = 0 ] || fail "disabled screen resumed omp"

say "3. restarting the client and then herdr keeps the agent asleep; restored shells expose no raw commands"
SCREEN_PID=$(screen_pid "$PANE")
restart_loop
settle
wait_eq "client restart kept the screen process" 15 "$SCREEN_PID" screen_pid "$PANE"
# Hold back the startup hook so the restored workspace is observable before the node repairs its pane.
NODE_CONFIG=$HOME/.config/rostr/node.toml
kill "$(loop_pid)"
wait_eq "node disconnected before herdr restart" 15 false node_connected
mv "$NODE_CONFIG" "$NODE_CONFIG.held"
herdr_stop
herdr_start
herdr workspace list | jq -e 'any(.result.workspaces[]; .label == "sleep-test")' >/dev/null
! sleeping_pane >/dev/null || fail "sleep screen ran while the client was stopped"
contact | no_raw_commands || fail "disconnected contact exposed raw commands for the restored shell"
mv "$NODE_CONFIG.held" "$NODE_CONFIG"
herdr plugin action invoke reconcile --plugin rostr >/dev/null
wait_for "herdr restart restored a sleep screen" 40 sleeping_pane
PANE=$(sleeping_pane)
wait_for "restored screen has a newly verified contact address" 20 sleep_contact_at "$PANE"
[ "$(agent_field "$SLEEPER" asleep_at)" = "$ASLEEP_AT" ] || fail "restart changed the sleep timestamp"
[ "$(wc -l <"$SESSION")" = "$LINES" ] || fail "restart ran omp instead of just restoring the sleep screen"
wait_for "focused guard restored" 30 herdr agent get focused
herdr agent focus focused >/dev/null

say "4. off disables even an explicit duration and leaves an existing sleeper alone"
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

say "5. with the server unreachable, pasted multiline input execs omp and reaches its original session"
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

say "6. a default-policy sleeper wakes via CLI with no prompt"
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

say "7. expiry closes an asleep pane and retires the agent"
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
say "PASS: sleep guards and activity, safe contact, both restarts, offline same-PID resume, CLI wake, off and expiry"
