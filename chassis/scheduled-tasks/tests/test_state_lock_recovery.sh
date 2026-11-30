#!/bin/zsh
# Regression test for behalfbot#324: a state-lock holder that dies mid-write
# must not wedge every later writer.
#
# Before #324 the stale branch ran `rmdir` on a lock dir that still held its
# `pid` file, so it always failed, and its `continue` skipped both the sleep
# and the 10s timeout: every later writer busy-looped forever. Each writer
# below runs in the background under a 15s watchdog, so against that code
# this suite reports HUNG instead of hanging CI.
#
# Recovery passing "because the write landed" proves nothing on its own: the
# 10s timeout lets a writer proceed unlocked, and that write lands too. So
# every recovery case also asserts the writer finished well under the
# timeout and that no "proceeding unlocked" warning was logged.
#
# Run from repo root:
#   zsh chassis/scheduled-tasks/tests/test_state_lock_recovery.sh

set -uo pipefail
zmodload zsh/datetime

SCRIPT_DIR="${0:A:h}"
DISPATCHER="${SCRIPT_DIR}/../heartbeat-dispatcher.sh"

TMP_HOME=$(mktemp -d)
HOLDER_PIDS=()
cleanup() {
    local p
    for p in "${HOLDER_PIDS[@]}"; do kill -9 "$p" 2>/dev/null; done
    rm -rf "$TMP_HOME"
}
trap cleanup EXIT

export CUSTOMER_HOME="$TMP_HOME"
export CHASSIS_HOME="$TMP_HOME"
mkdir -p "$TMP_HOME/scheduled-tasks" "$TMP_HOME/logs/scheduled"

export DISPATCHER_TEST_SOURCE=1
source "$DISPATCHER"

LOCK_DIR="${STATE_FILE}.lock"
PASSED=0
FAILED=0
pass() { echo "PASS: $1"; PASSED=$((PASSED + 1)); }
fail() { echo "FAIL: $1"; FAILED=$((FAILED + 1)); }

reset_state() {
    rm -rf "$LOCK_DIR"
    rm -f "$STATE_FILE"
    : > "$LOG_FILE"
    init_state
}

# Wait for every pid given, up to $1 seconds. Returns 1 and kills the
# stragglers if any is still running at the deadline.
wait_all() {
    local deadline=$(( EPOCHREALTIME + $1 )); shift
    local p alive
    while true; do
        alive=0
        for p in "$@"; do kill -0 "$p" 2>/dev/null && alive=1; done
        (( alive )) || break
        if (( EPOCHREALTIME > deadline )); then
            for p in "$@"; do kill -9 "$p" 2>/dev/null; done
            for p in "$@"; do wait "$p" 2>/dev/null; done
            return 1
        fi
        sleep 0.05
    done
    for p in "$@"; do wait "$p" 2>/dev/null; done
    return 0
}

# Start a process that takes the real lock and then dies with SIGKILL while
# holding it - the kill -9 / OOM case. `exec sleep` keeps the holder's PID
# the same one _state_lock_acquire wrote into the lock dir. Reaping it with
# `wait` matters: kill -0 still succeeds on an unreaped zombie.
make_dead_holder() {
    ( _state_lock_acquire && exec sleep 60 ) </dev/null >/dev/null 2>&1 &
    local hp=$!
    HOLDER_PIDS+=("$hp")
    local i
    # The plain `pid` file is the pre-#324 format; accepting it lets this
    # suite run as a negative control against the old dispatcher.
    for i in {1..100}; do
        [[ -e "$LOCK_DIR/pid.$hp" || -s "$LOCK_DIR/pid" ]] && break
        sleep 0.05
    done
    if [[ ! -e "$LOCK_DIR/pid.$hp" && ! -s "$LOCK_DIR/pid" ]]; then
        echo "setup: holder $hp never took the lock" >&2
        return 1
    fi
    kill -9 "$hp"
    wait "$hp" 2>/dev/null
    DEAD_PID=$hp
}

no_unlocked_warning() {
    ! grep -q "proceeding unlocked" "$LOG_FILE"
}

takeovers() {
    grep -c "took over from dead holder" "$LOG_FILE" | tr -d ' '
}

# --- 1. holder killed mid-write: the next writer recovers ---------------
reset_state
make_dead_holder || exit 1
if [[ -d "$LOCK_DIR" ]] && ! kill -0 "$DEAD_PID" 2>/dev/null; then
    pass "precondition: lock dir left behind by dead holder $DEAD_PID"
else
    fail "precondition: expected a stale lock owned by dead pid $DEAD_PID"
fi

t0=$EPOCHREALTIME
set_state "after-kill" "marker" "recovered" &
w=$!
if wait_all 15 "$w"; then
    elapsed=$(( EPOCHREALTIME - t0 ))
    got=$(get_state "after-kill" "marker")
    [[ "$got" == "recovered" ]] && pass "writer after a killed holder landed its write" \
        || fail "writer after a killed holder: expected 'recovered', got '${got:-<empty>}'"
    (( elapsed < 3 )) && pass "recovery took ${elapsed[1,5]}s, not the 10s unlocked fallback" \
        || fail "recovery took ${elapsed}s - that is the 10s unlocked fallback, not recovery"
    no_unlocked_warning && pass "no 'proceeding unlocked' warning logged" \
        || fail "writer fell back to an unlocked write"
    [[ "$(takeovers)" == 1 ]] && pass "exactly one takeover logged" \
        || fail "expected 1 takeover, log has $(takeovers)"
    [[ ! -e "$LOCK_DIR" ]] && pass "lock released after the recovered write" \
        || fail "lock dir still present after the recovered write: $(ls "$LOCK_DIR")"
else
    fail "HUNG: writer never finished within 15s after its lock holder was killed (behalfbot#324)"
fi

# --- 2. N waiters race for one stale lock: exactly one takes it at a time -
# Every waiter increments the SAME counter, so a second writer slipping in
# alongside the one that took over the dead lock shows up as a lost
# increment, and two takeovers of the one dead owner file show up in the log.
WAITERS=20
reset_state
make_dead_holder || exit 1
t0=$EPOCHREALTIME
pids=()
for i in $(seq 1 $WAITERS); do
    increment_fire_count "shared" &
    pids+=($!)
done
if wait_all 30 "${pids[@]}"; then
    elapsed=$(( EPOCHREALTIME - t0 ))
    got=$(jq -r '.shared.fire_count // ""' "$STATE_FILE")
    [[ "$got" == "$WAITERS" ]] && pass "$WAITERS concurrent waiters on a stale lock: fire_count is exactly $WAITERS" \
        || fail "$WAITERS concurrent waiters on a stale lock: fire_count '${got:-<empty>}', expected $WAITERS - mutual exclusion broke"
    [[ "$(takeovers)" == 1 ]] && pass "the dead holder's lock was taken over exactly once" \
        || fail "dead holder's lock taken over $(takeovers) times, expected 1"
    no_unlocked_warning && pass "no waiter fell back to an unlocked write" \
        || fail "a waiter fell back to an unlocked write"
    (( elapsed < 9 )) && pass "all $WAITERS waiters done in ${elapsed[1,5]}s" \
        || fail "waiters took ${elapsed}s"
    [[ ! -e "$LOCK_DIR" ]] && pass "lock released after the last waiter" \
        || fail "lock dir left behind after all waiters finished"
else
    fail "HUNG: $WAITERS waiters on a stale lock did not finish within 30s (behalfbot#324)"
fi

# --- 3. a pre-#324 lock (plain `pid` file) with a dead pid is recovered ----
# Locks an older dispatcher left stuck on disk must clear after upgrade.
reset_state
( exit 0 ) &
old_pid=$!
wait "$old_pid" 2>/dev/null
mkdir "$LOCK_DIR"
echo "$old_pid" > "$LOCK_DIR/pid"
set_state "legacy" "marker" "ok" &
w=$!
if wait_all 15 "$w"; then
    [[ "$(get_state legacy marker)" == "ok" ]] && no_unlocked_warning \
        && [[ "$(takeovers)" == 1 ]] && [[ ! -e "$LOCK_DIR" ]] \
        && pass "pre-#324 stale lock (plain pid file) recovered under the lock" \
        || fail "pre-#324 stale lock: write='$(get_state legacy marker)' takeovers=$(takeovers) log=$(cat "$LOG_FILE")"
else
    fail "HUNG: writer never recovered a pre-#324 stale lock"
fi

# --- 4. a LIVE holder is never broken -----------------------------------
# Recovery must only fire on a dead owner. A writer queued behind a live
# holder waits for its release and takes no lock away from it.
reset_state
( _state_lock_acquire && sleep 1 && _state_lock_release ) </dev/null >/dev/null 2>&1 &
live=$!
HOLDER_PIDS+=("$live")
for i in {1..100}; do [[ -e "$LOCK_DIR/pid.$live" ]] && break; sleep 0.05; done
t0=$EPOCHREALTIME
set_state "behind-live" "marker" "waited" &
w=$!
if wait_all 15 "$w" "$live"; then
    elapsed=$(( EPOCHREALTIME - t0 ))
    (( elapsed >= 0.5 )) && pass "writer waited ${elapsed[1,5]}s for the live holder" \
        || fail "writer finished in ${elapsed}s - it did not wait for the live holder"
    [[ "$(takeovers)" == 0 ]] && no_unlocked_warning \
        && pass "live holder's lock was not taken over" \
        || fail "live holder's lock was taken over or bypassed: $(cat "$LOG_FILE")"
    [[ "$(get_state behind-live marker)" == "waited" ]] && pass "writer behind a live holder landed its write" \
        || fail "writer behind a live holder lost its write"
else
    fail "HUNG: writer behind a live holder never finished"
fi

echo "$PASSED passed, $FAILED failed"
[[ $FAILED -eq 0 ]]
