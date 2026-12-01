#!/bin/zsh
# Template-parse and end-to-end coverage for the two chassis default-on
# heartbeats added together: `operator-inbox` and `github-notifications`.
#
# Part A sources the dispatcher (DISPATCHER_TEST_SOURCE=1) against a copy of
# HEARTBEATS.md.template laid out the way a container install sees it, with
# state/chassis-root pointing at this checkout's chassis tree, and proves the
# dispatcher's own parser finds both blocks, reads every field, resolves the
# gather and prompt paths, and gets a stable dedup identity from each
# dedupe_key. A block that parses wrong is silently dormant, which is the
# failure this guards.
#
# Part B runs the real dispatcher as a child process over the template's own
# blocks, with `claude` stubbed on PATH. The stub plays the agent: it acks each
# operator message it is handed with operator-inbox-done.sh. Proves the whole
# loop: an empty inbox costs nothing, a message sent with operator-say.sh fires
# exactly once, the message ends up in done/, and the next tick is quiet. Also
# proves github-notifications without a GITHUB_PAT never fires.
#
# No network, no docker. Run from repo root:
#   zsh chassis/scheduled-tasks/tests/test_default_heartbeats.sh

set -uo pipefail

SCRIPT_DIR="${0:A:h}"
DISPATCHER="${SCRIPT_DIR}/../heartbeat-dispatcher.sh"
CHASSIS_TREE="${SCRIPT_DIR:h:h}"
TEMPLATE="${CHASSIS_TREE}/HEARTBEATS.md.template"

TMP_HOME=$(mktemp -d)
cleanup() { rm -r -f "$TMP_HOME"; }
trap cleanup EXIT

FAIL=0
CASES=0
ok() { CASES=$((CASES + 1)); }
fail() { echo "FAIL: $1"; FAIL=1; CASES=$((CASES + 1)); }
assert_eq() { if [[ "$1" == "$2" ]]; then ok; else fail "$3 (expected '$2', got '$1')"; fi; }
assert_true() { if eval "$1"; then ok; else fail "$2"; fi; }

unset GITHUB_PAT

# ---------------------------------------------------------------------------
# Part A: the template parses
# ---------------------------------------------------------------------------
A_HOME="$TMP_HOME/a"
mkdir -p "$A_HOME/state" "$A_HOME/scheduled-tasks" "$A_HOME/logs/scheduled" "$A_HOME/logs/telemetry"
ln -s "$CHASSIS_TREE" "$A_HOME/state/chassis-root"
cp "$TEMPLATE" "$A_HOME/HEARTBEATS.md"

(
    export CUSTOMER_HOME="$A_HOME" CHASSIS_HOME="$A_HOME" DISPATCHER_TEST_SOURCE=1
    source "$DISPATCHER"
    # main() word-splits this list (heartbeats=($(list_heartbeats))), so the
    # name is the heading's first word, as get_config_field reads it.
    names=$(list_heartbeats | tr ' ' '\n')
    for hb in operator-inbox github-notifications; do
        print -r -- "$names" | grep -qx "$hb" && ok || fail "list_heartbeats does not find $hb"
        for field in schedule condition prompt model budget criticality max_fires_per_day realert_after dedupe_key; do
            [[ -n "$(get_config_field "$hb" "$field")" ]] && ok || fail "$hb: field $field does not parse"
        done
        gather=$(get_config_multiline "$hb" gather)
        gather_path="${gather%% *}"
        [[ -x "$A_HOME/$gather_path" ]] && ok || fail "$hb: gather $gather_path does not resolve to an executable from CUSTOMER_HOME"
        prompt=$(get_config_field "$hb" prompt)
        [[ -f "$A_HOME/$prompt" ]] && ok || fail "$hb: prompt $prompt does not resolve from CHASSIS_HOME"
        parse_duration_seconds "$(get_config_field "$hb" realert_after)" >/dev/null && ok || fail "$hb: realert_after is not a duration"
        assert_eq "$(get_config_field "$hb" condition)" "threshold count > 0" "$hb: gather-first condition"
    done

    # Dedup identity: same message set means same condition, a new message is news.
    p1='{"count":1,"items":[{"id":"a","from":"op","sent_at":"t1","ref":"","body":"x"}]}'
    p1b='{"count":1,"items":[{"id":"a","from":"op","sent_at":"t1","ref":"","body":"x edited"}]}'
    p2='{"count":2,"items":[{"id":"a","from":"op","sent_at":"t1","ref":"","body":"x"},{"id":"b","from":"op","sent_at":"t2","ref":"","body":"y"}]}'
    f1=$(heartbeat_fingerprint operator-inbox "threshold count > 0" "$p1")
    f1b=$(heartbeat_fingerprint operator-inbox "threshold count > 0" "$p1b")
    f2=$(heartbeat_fingerprint operator-inbox "threshold count > 0" "$p2")
    [[ -n "$f1" && "$f1" == "$f1b" ]] && ok || fail "operator-inbox fingerprint must be the message ids only"
    [[ "$f1" != "$f2" ]] && ok || fail "operator-inbox fingerprint must change when a new message arrives"

    g1='{"count":1,"items":[{"thread_id":"1","reason":"mention","updated_at":"t1","title":"a"}]}'
    g1b='{"count":1,"items":[{"thread_id":"1","reason":"mention","updated_at":"t1","title":"renamed"}]}'
    g2='{"count":1,"items":[{"thread_id":"1","reason":"comment","updated_at":"t2","title":"a"}]}'
    h1=$(heartbeat_fingerprint github-notifications "threshold count > 0" "$g1")
    h1b=$(heartbeat_fingerprint github-notifications "threshold count > 0" "$g1b")
    h2=$(heartbeat_fingerprint github-notifications "threshold count > 0" "$g2")
    [[ -n "$h1" && "$h1" == "$h1b" ]] && ok || fail "github-notifications fingerprint must ignore titles"
    [[ "$h1" != "$h2" ]] && ok || fail "github-notifications fingerprint must change on new thread activity"

    print "CASES=$CASES FAIL=$FAIL" > "$A_HOME/result"
)
eval "$(cat "$A_HOME/result" 2>/dev/null || echo 'FAIL=1')"
[[ -f "$A_HOME/result" ]] || echo "FAIL: part A did not complete"

# The chassis linter agrees.
if CHASSIS_HOME="$A_HOME" bash "$CHASSIS_TREE/scripts/validate-heartbeats.sh" "$A_HOME/HEARTBEATS.md" >"$TMP_HOME/validate.out" 2>&1; then
    ok
else
    if grep -E 'operator-inbox|github-notifications' "$TMP_HOME/validate.out"; then
        fail "validate-heartbeats.sh flags a new block"
    else
        ok
    fi
fi

# ---------------------------------------------------------------------------
# Part B: a real dispatcher tick, end to end
# ---------------------------------------------------------------------------
B_HOME="$TMP_HOME/b"
mkdir -p "$B_HOME/state" "$B_HOME/scheduled-tasks" "$B_HOME/logs/scheduled" \
         "$B_HOME/logs/telemetry" "$B_HOME/bin"
ln -s "$CHASSIS_TREE" "$B_HOME/state/chassis-root"

# The two blocks exactly as the template ships them, every tick due.
awk '
    /^## (operator-inbox|github-notifications) / { keep = 1; print; next }
    /^## / { keep = 0 }
    keep
' "$TEMPLATE" | sed -E 's/^schedule: .*/schedule: every 0m/' > "$B_HOME/HEARTBEATS.md"

cat > "$B_HOME/bin/claude" <<'STUB'
#!/bin/bash
input="$(cat)"
calls="$CUSTOMER_HOME/claude-calls.log"
if grep -q '^# Operator inbox' <<<"$input"; then
    echo operator-inbox >> "$calls"
    for id in $(grep -oE '"id":"[^"]+"' <<<"$input" | cut -d'"' -f4); do
        bash "$CUSTOMER_HOME/state/chassis-root/scripts/operator-inbox-done.sh" "$id" "stub agent handled it" >/dev/null
    done
elif grep -q '^# GitHub inbox' <<<"$input"; then
    echo github-notifications >> "$calls"
else
    echo unknown >> "$calls"
fi
printf '%s\n' '{"result":"handled","cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":10}}'
STUB
chmod +x "$B_HOME/bin/claude"

tick() {
    env -u GITHUB_PAT PATH="$B_HOME/bin:$PATH" CHASSIS_HOME="$B_HOME" CUSTOMER_HOME="$B_HOME" \
        zsh "$DISPATCHER"
}
calls() {
    [[ -f "$B_HOME/claude-calls.log" ]] || { echo 0; return; }
    grep -c "^$1\$" "$B_HOME/claude-calls.log"
}

tick
assert_eq "$(calls operator-inbox)" "0" "empty inbox: no model call"
assert_eq "$(calls github-notifications)" "0" "no GITHUB_PAT: no model call"

out=$(CUSTOMER_HOME="$B_HOME" bash "$B_HOME/state/chassis-root/scripts/operator-say.sh" --from operator --ref https://example.test/issues/1 "please rebase PR 1")
MSG_ID="${out#queued }"

tick
assert_eq "$(calls operator-inbox)" "1" "a waiting message fires the model once"
assert_true "[[ -f '$B_HOME/inbox/operator/done/$MSG_ID.md' ]]" "the handled message is in done/"
assert_true "[[ ! -e '$B_HOME/inbox/operator/$MSG_ID.md' ]]" "the handled message left the inbox"

tick
assert_eq "$(calls operator-inbox)" "1" "the next tick is quiet: nothing delivered twice"
assert_eq "$(calls github-notifications)" "0" "github-notifications stays silent without a token"
assert_eq "$(calls unknown)" "0" "no other prompt fired"

LOG="$B_HOME/logs/scheduled/$(date +%Y-%m-%d)-dispatcher.log"
assert_true "grep -q 'FIRE operator-inbox' '$LOG'" "dispatcher log records the operator-inbox fire"
assert_true "! grep -q 'ERROR operator-inbox\|ERROR github-notifications' '$LOG'" "no gather or prompt errors in the dispatcher log"

if [[ $FAIL -eq 0 ]]; then
    echo "test_default_heartbeats: all $CASES cases passed"
else
    echo "test_default_heartbeats: failures above ($CASES cases)"
fi
exit $FAIL
