#!/bin/zsh
# End-to-end coverage for behalfbot#386: run the real dispatcher over stubbed
# `claude` and `curl`, and prove that
#
#   - an output-validator verdict of {"pass": false} quarantines the artifact,
#     alerts ops and skips the notification. `.pass // true` could never yield
#     false, so every verdict used to log PASS;
#   - every verdict that is not an explicit false still ships the artifact, and
#     an unusable one says so in the log;
#   - an artifact the dispatcher cut is declared as cut to the checker;
#   - the checker gets no tools, no MCP servers and no permission bypass;
#   - the checker's token usage reaches its telemetry row;
#   - a fire that hits the 20-minute limit is not retried, is recorded as a
#     timeout, and still feeds the circuit breaker and the global alarm.
#
# Run from repo root:
#   zsh chassis/scheduled-tasks/tests/test_output_validator_e2e.sh
#
# DISPATCHER=<path> runs it against another copy of the dispatcher.

set -uo pipefail

SCRIPT_DIR="${0:A:h}"
DISPATCHER="${DISPATCHER:-${SCRIPT_DIR}/../heartbeat-dispatcher.sh}"

TMP_HOME=$(mktemp -d)
cleanup() { rm -r -f "$TMP_HOME"; }
trap cleanup EXIT

mkdir -p "$TMP_HOME/scheduled-tasks" "$TMP_HOME/bin" "$TMP_HOME/prompts" \
         "$TMP_HOME/verdicts" "$TMP_HOME/seen"
echo '{"mcpServers":{}}' > "$TMP_HOME/.mcp.json"

# --- Stub claude. The checker call is told apart by its prompt, and answers
# --- with whatever verdicts/<heartbeat> holds. Main prompts are "HB:<name>".
cat > "$TMP_HOME/bin/claude" <<'STUB'
#!/bin/sh
input=$(cat)
name=$(printf '%s\n' "$input" | sed -n 's/.*HB:\([a-z-]*\).*/\1/p' | head -1)
role=main
case "$input" in *"Five Failure Modes"*) role=checker ;; esac
echo x >> "$CUSTOMER_HOME/seen/$name.$role.calls"
printf '%s\n' "$@" > "$CUSTOMER_HOME/seen/$name.$role.argv"
printf '%s\n' "$input" > "$CUSTOMER_HOME/seen/$name.$role.stdin"

if [ "$role" = checker ]; then
    jq -n --rawfile r "$CUSTOMER_HOME/verdicts/$name" '{result: $r, total_cost_usd: 0.0123,
        usage: {input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44}}'
    [ "$name" = checker-error ] && exit 1
    exit 0
fi

calls=$(grep -c x "$CUSTOMER_HOME/seen/$name.main.calls")
case "$name" in
    flaky) exit 1 ;;
    mixed) [ "$calls" -eq 1 ] && exit 1; exec /bin/sleep 30 ;;
    slow)  exec /bin/sleep 30 ;;
esac
pad=""
[ "$name" = long ] && pad=$(awk 'BEGIN { for (i = 0; i < 900; i++) printf "filler %d ", i }')
jq -n --arg n "$name" --arg pad "$pad" \
    '{result: "notify: true\nsummary: note-\($n)\nHB:\($n) C:\\new\\table \($pad) THE-END", total_cost_usd: 0.05, usage: {}}'
STUB

# --- The dispatcher's 20-minute limit, shortened to 5 seconds. Uses the real
# --- GNU binary where there is one so that exit 124 is really its exit code.
REAL_TIMEOUT="$(command -v gtimeout 2>/dev/null || command -v timeout 2>/dev/null || true)"
export REAL_TIMEOUT
cat > "$TMP_HOME/bin/gtimeout" <<'STUB'
#!/bin/sh
shift
[ -n "$REAL_TIMEOUT" ] && exec "$REAL_TIMEOUT" 5 "$@"
flag="$CUSTOMER_HOME/.timed-out.$$"
"$@" &
pid=$!
( /bin/sleep 5; : > "$flag"; kill "$pid" ) > /dev/null 2>&1 &
dog=$!
wait "$pid"
rc=$?
kill "$dog" 2>/dev/null
[ -f "$flag" ] && exit 124
exit "$rc"
STUB

# Retry backoff costs 80 seconds a fire otherwise.
printf '#!/bin/sh\nexit 0\n' > "$TMP_HOME/bin/sleep"

cat > "$TMP_HOME/bin/curl" <<'STUB'
#!/bin/sh
url=""
data=""
while [ $# -gt 0 ]; do
    case "$1" in
        -d) data="$2"; shift ;;
        http*) url="$1" ;;
    esac
    shift
done
printf '%s' "$data" | jq -c --arg url "$url" '{url: $url, content}' >> "$CUSTOMER_HOME/seen/posts.jsonl"
STUB
chmod +x "$TMP_HOME/bin/"*

# --- Verdicts, as the checker's raw answer text.
V="$TMP_HOME/verdicts"
print -r -- '{"pass": true, "mode": null, "reason": null}' > "$V/good"
print -r -- '{"pass": false, "mode": "scope_creep", "reason": "line one\nline \"two\""}' > "$V/blocked"
print -r -- '```json
{"pass": false, "mode": "context_loss", "reason": "has {braces}"}
```' > "$V/fenced"
print -r -- '{"mode": null, "reason": null}' > "$V/missing"
print -r -- '{"pass": null}' > "$V/nulled"
print -r -- '{"pass": "false"}' > "$V/stringy"
print -r -- 'I could not decide.' > "$V/prose"
print -r -- '{"pass": false, "mode": ' > "$V/broken"
print -r -- '{"pass": false, "mode": "scope_creep", "reason": "x"}' > "$V/checker-error"
print -r -- '{"pass": true}' > "$V/long"

VALIDATED=(good blocked fenced missing nulled stringy prose broken checker-error long)
# Order matters: slow is the third failure in a row, so the global alarm fires on it.
FAILING=(flaky mixed slow)

for hb in $VALIDATED $FAILING; do
    echo "HB:$hb write the artifact" > "$TMP_HOME/prompts/$hb.md"
    {
        printf '## %s\n\n```yaml\n' "$hb"
        printf 'schedule: every 0m\ngather: scheduled-tasks/gather-one.sh\n'
        printf 'condition: threshold count > 0\nprompt: prompts/%s.md\n' "$hb"
        printf 'model: haiku\nbudget: 0.10\ncriticality: normal\noutput_validator: true\n```\n\n'
    } >> "$TMP_HOME/HEARTBEATS.md"
done
printf '#!/bin/sh\necho %s\n' "'{\"count\":1}'" > "$TMP_HOME/scheduled-tasks/gather-one.sh"
chmod +x "$TMP_HOME/scheduled-tasks/gather-one.sh"

FAIL=0
CASES=0
ok() { CASES=$((CASES + 1)); }
fail() { echo "FAIL: $1"; FAIL=1; CASES=$((CASES + 1)); }
assert_eq() {
    if [[ "$1" == "$2" ]]; then ok; else fail "$3 (expected '$2', got '$1')"; fi
}
assert_has() {
    if [[ "$1" == *"$2"* ]]; then ok; else fail "$3 (no '$2')"; fi
}
assert_lacks() {
    if [[ "$1" != *"$2"* ]]; then ok; else fail "$3 (found '$2')"; fi
}

run_tick() {
    PATH="$TMP_HOME/bin:$PATH" \
    CHASSIS_HOME="$TMP_HOME" CUSTOMER_HOME="$TMP_HOME" \
    DISCORD_WEBHOOK_URL="http://stub/main" DISCORD_OPS_WEBHOOK_URL="http://stub/ops" \
        zsh "$DISPATCHER"
}
state() { jq -r --arg n "$1" --arg f "$2" '.[$n][$f] // ""' "$TMP_HOME/scheduled-tasks/heartbeat-state.json"; }
calls() { grep -c x "$TMP_HOME/seen/$1.$2.calls" 2>/dev/null || true; }
seen() { cat "$TMP_HOME/seen/$1" 2>/dev/null; }
posts() { jq -r --arg u "http://stub/$1" 'select(.url == $u) | .content' "$TMP_HOME/seen/posts.jsonl" 2>/dev/null; }
artifact() { echo "$TMP_HOME/briefings/$(date +%Y-%m-%d)-$1.md"; }

run_tick
LOG_TEXT=$(cat "$TMP_HOME"/logs/scheduled/*-dispatcher.log 2>/dev/null)
if [[ -z "$LOG_TEXT" ]]; then
    echo "FAIL: no dispatcher log - the run never happened"
    exit 1
fi
OPS=$(posts ops)
MAIN=$(posts main)

# --- pass: false blocks, bare or in a code fence.
for hb in blocked fenced; do
    assert_eq "$(state $hb last_result)" "validator_blocked" "$hb: pass:false must block the artifact"
    if [[ -f "$(artifact $hb).quarantined" && ! -f "$(artifact $hb)" ]]; then ok
    else fail "$hb: the artifact must be moved to .quarantined"; fi
    assert_lacks "$MAIN" "note-$hb" "$hb: a blocked artifact must not be announced"
    assert_has "$OPS" "validator blocked $hb" "$hb: ops must hear about it"
done
assert_has "$OPS" $'line one\nline "two"\nArtifact at:' "the ops alert carries the reason, with real line breaks"
assert_has "$OPS" "scope_creep" "the ops alert names the failure mode"

# --- Everything else ships.
for hb in good missing nulled stringy prose broken checker-error long; do
    assert_eq "$(state $hb last_result)" "success" "$hb: must not block"
    if [[ -f "$(artifact $hb)" ]]; then ok; else fail "$hb: the artifact must stay in place"; fi
    assert_has "$MAIN" "note-$hb" "$hb: the notification must go out"
done
assert_has "$LOG_TEXT" "VALIDATOR missing - no usable verdict (missing), fail-open" "a missing verdict is logged"
assert_has "$LOG_TEXT" "VALIDATOR nulled - no usable verdict (null), fail-open" "a null verdict is logged"
assert_has "$LOG_TEXT" "VALIDATOR stringy - no usable verdict (non-boolean), fail-open" "a non-boolean verdict is logged"
assert_has "$LOG_TEXT" "VALIDATOR prose - no usable verdict (unparseable), fail-open" "an answer with no JSON is logged"
assert_has "$LOG_TEXT" "VALIDATOR broken - no usable verdict (unparseable), fail-open" "broken JSON is logged"
assert_has "$LOG_TEXT" "VALIDATOR checker-error - haiku call failed or timed out (exit 1), fail-open" "a failed checker call is logged"

# --- The cut is declared, and only when there was one.
LONG_IN=$(seen long.checker.stdin)
assert_has "$LONG_IN" "WE cut it" "a cut artifact needs the prompt line saying the cut is ours"
assert_has "$LONG_IN" "[CUT BY THE CHECKER: first 4000 of " "a cut artifact ends in the marker"
assert_lacks "$LONG_IN" "THE-END" "control: the long artifact really was cut"
GOOD_IN=$(seen good.checker.stdin)
assert_lacks "$GOOD_IN" "CUT BY THE CHECKER" "an artifact shown in full must not be called cut"
assert_has "$GOOD_IN" 'C:\new\table' "backslashes in the artifact reach the checker unchanged"
assert_has "$GOOD_IN" "THE-END" "a short artifact reaches the checker in full"

# --- No tools, no MCP, no bypass.
ARGV=$(seen good.checker.argv)
assert_has "$ARGV" $'--tools\n\n' "the checker must be given an empty tool list"
assert_has "$ARGV" "--strict-mcp-config" "the checker must ignore configured MCP servers"
assert_has "$ARGV" "--safe-mode" "the checker must not load the install's CLAUDE.md, hooks or plugins"
assert_lacks "$ARGV" "--mcp-config" "the checker must not be handed the install's MCP config"
assert_lacks "$ARGV" "--dangerously-skip-permissions" "the checker must not bypass permissions"
assert_has "$(seen good.main.argv)" "--mcp-config" "control: the main fire does get the MCP config"

# --- Telemetry.
row() {
    cat "$TMP_HOME"/logs/telemetry/*-usage.jsonl | jq -c --arg n "$1" 'select(.heartbeat == $n)
        | [.model, .cost_usd, .input_tokens, .output_tokens, .cache_read_tokens, .cache_create_tokens, .exit_code]'
}
assert_eq "$(row good-validator)" '["haiku",0.0123,11,22,33,44,0]' "the checker's row carries its real usage"
assert_eq "$(row checker-error-validator)" '["haiku",0.0123,11,22,33,44,1]' "a failed checker call is billed too, so it is recorded"

# --- Timeouts end the fire; other failures still get three attempts.
assert_eq "$(calls slow main)" "1" "a timed-out fire must not be retried"
assert_eq "$(state slow last_result)" "claude_timed_out" "a timed-out fire is recorded as such"
assert_eq "$(calls mixed main)" "2" "a retry that times out ends the fire there"
assert_eq "$(state mixed last_result)" "claude_timed_out" "a retry that times out is recorded as such"
assert_eq "$(calls flaky main)" "3" "an ordinary failure still gets three attempts"
assert_eq "$(state flaky last_result)" "claude_failed_after_3_attempts" "an ordinary failure keeps its label"
assert_eq "$(row slow | jq -c '.[-1]')" "124" "the usage row carries the timeout's exit code"

# --- A timeout is still a failure to everything that counts failures.
assert_eq "$(state slow claude_fail_streak)" "1" "a timed-out fire counts toward the heartbeat's own streak"
assert_eq "$(state slow last_fired)" "" "a timed-out fire is not a completed one"
assert_eq "$(state _dispatcher claude_global_fail_streak)" "3" "a timed-out fire counts toward the global streak"
assert_eq "$(state _dispatcher claude_global_failed_names)" "flaky mixed slow" "a timed-out fire names its heartbeat in the global alarm"
assert_has "$OPS" "claude -p is failing for every heartbeat" "a timed-out fire can trip the global alarm"
assert_has "$OPS" "stopped by the 20-minute limit" "the global alarm says the last failure was a timeout"

run_tick
assert_eq "$(state slow claude_fail_streak)" "2" "a second timeout extends the streak"
if [[ -n "$(state slow circuit_open_until)" ]]; then ok; else fail "repeated timeouts must open the circuit breaker"; fi

if [[ $FAIL -eq 0 ]]; then
    echo "PASS: $CASES assertions"
    exit 0
else
    echo "FAILED ($CASES assertions run)"
    exit 1
fi
