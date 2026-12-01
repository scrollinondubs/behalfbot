#!/bin/bash
# gather-local-health.sh - Local host posture probe for chassis installs.
#
# Heartbeat-compatible gather script. Checks the chassis runtime
# environment for signs of trouble (disk pressure, memory pressure, stuck
# dispatcher, silent dispatcher) and emits the standard gather JSON
# contract.
#
# Cross-platform: detects Linux vs macOS for memory probing. Disk + lock
# staleness + dispatcher-silence checks use POSIX-friendly commands so
# they work on both.
#
# Output (gather JSON contract):
#   {
#     "count": N,                     # number of issues detected
#     "issues": ["disk_92pct", ...],  # tag list - dispatcher logs verbatim
#     "disk_pct": 47,
#     "available_memory": "8192MB"   | "unknown"
#   }
#
# Issue tags emitted:
#   disk_<pct>pct                  - disk usage > DISK_PCT_THRESHOLD (default 85)
#   low_memory_<n>MB               - available memory < MEM_MB_FLOOR (default 2048)
#   dispatcher_stuck_<n>s          - dispatcher.lock older than LOCK_STALE_S (default 1800)
#   dispatcher_silent_<n>s         - no heartbeat-state update for > SILENCE_S (default 7200)
#   heartbeat_state_unreadable     - heartbeat-state.json exists but jq could not
#                                    parse it, so the silence check could not run
#
# `--disk-only` runs check 1 alone and adds the fields the default-on
# `disk-space` heartbeat needs (behalfbot disk floor, 2026-12-01):
#   {"count": 0|1, "issues": [...], "disk_pct": 91, "disk_free_gb": 3.4,
#    "disk_path": "/", "level": "ok" | "warn" | "critical"}
# `level` is the dedup key: it moves only when usage crosses a threshold,
# while disk_pct ticks every few minutes on a filling disk. Wiring the full
# probe instead would page small boxes on the memory floor as well.
# DISK_PATH (default /) picks the filesystem. Inside the chassis container /
# is the overlay root, which df reports as the docker data root's filesystem:
# on a single-disk Linux box that is the host root disk shared with Postgres
# and the images.
#
# Customer-specific health checks (Ollama presence, launchd / systemd unit
# state, Mac-Mini-specific peripherals, etc.) live in a sibling hook at
# $CHASSIS_HOME/scheduled-tasks/local-health-hooks.sh - sourced AFTER this
# script's core checks complete, with `issues` available as an array. See
# the customer-hooks pattern in scrollinondubs/behalfbot#74.

set -euo pipefail

: "${CHASSIS_HOME:?CHASSIS_HOME must be set (chassis dispatcher exports it)}"

DISK_PCT_THRESHOLD="${DISK_PCT_THRESHOLD:-85}"
MEM_MB_FLOOR="${MEM_MB_FLOOR:-2048}"
LOCK_STALE_S="${LOCK_STALE_S:-1800}"       # 30 min
SILENCE_S="${SILENCE_S:-7200}"             # 2 hr
DISK_CRITICAL_PCT="${DISK_CRITICAL_PCT:-95}"
DISK_PATH="${DISK_PATH:-/}"

DISK_ONLY=0
if [[ "${1:-}" == "--disk-only" ]]; then
    DISK_ONLY=1
fi

issues=()

# 1. Disk usage on the root filesystem. -P keeps each filesystem on one line
# (a long device name wraps otherwise and shifts the columns).
disk_line=$(df -Pk "$DISK_PATH" 2>/dev/null | awk 'NR==2')
disk_pct=$(printf '%s' "$disk_line" | awk '{gsub(/%/,"",$5); print $5}')
disk_free_kb=$(printf '%s' "$disk_line" | awk '{print $4}')
disk_level="ok"
if [[ "$disk_pct" =~ ^[0-9]+$ ]] && [[ $disk_pct -gt $DISK_PCT_THRESHOLD ]]; then
    issues+=("disk_${disk_pct}pct")
    disk_level="warn"
    if [[ $disk_pct -ge $DISK_CRITICAL_PCT ]]; then
        disk_level="critical"
    fi
fi

if [[ $DISK_ONLY -eq 1 ]]; then
    count=${#issues[@]}
    if [[ $count -eq 0 ]]; then
        issues_json="[]"
    else
        issues_json=$(printf '%s\n' "${issues[@]}" | jq -R . | jq -s .)
    fi
    jq -n \
        --argjson count "$count" \
        --argjson issues "$issues_json" \
        --arg disk "$disk_pct" \
        --arg free_kb "$disk_free_kb" \
        --arg path "$DISK_PATH" \
        --arg level "$disk_level" \
        '{
            count: $count,
            issues: $issues,
            disk_pct: ($disk | try tonumber catch null),
            disk_free_gb: ($free_kb | try (tonumber / 1048576 * 10 | round / 10) catch null),
            disk_path: $path,
            level: $level
        }'
    exit 0
fi

# 2. Available memory. Linux + macOS have different probes; skip if neither.
avail_mb="unknown"
if [[ -r /proc/meminfo ]]; then
    # Linux: MemAvailable is the right metric post-3.14 kernel.
    avail_mb=$(awk '/MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
elif command -v vm_stat >/dev/null 2>&1; then
    # macOS: free + inactive pages × page-size.
    avail_mb=$(vm_stat | awk '/Pages free/ {free=$3} /Pages inactive/ {inactive=$3} END {gsub(/\./,"",free); gsub(/\./,"",inactive); print int((free+inactive)*4096/1048576)}')
fi
if [[ "$avail_mb" =~ ^[0-9]+$ ]] && [[ $avail_mb -lt $MEM_MB_FLOOR ]]; then
    issues+=("low_memory_${avail_mb}MB")
fi

# 3. Dispatcher lock staleness.
lock_file="${CHASSIS_HOME}/logs/scheduled/dispatcher.lock"
if [[ -f "$lock_file" ]]; then
    # `stat -c %Y` (GNU) and `stat -f %m` (BSD/macOS) both yield mtime epoch.
    lock_mtime=$(stat -c %Y "$lock_file" 2>/dev/null || stat -f %m "$lock_file" 2>/dev/null || echo 0)
    if [[ "$lock_mtime" =~ ^[0-9]+$ ]] && [[ $lock_mtime -gt 0 ]]; then
        lock_age=$(( $(date +%s) - lock_mtime ))
        if [[ $lock_age -gt $LOCK_STALE_S ]]; then
            issues+=("dispatcher_stuck_${lock_age}s")
        fi
    fi
fi

# 4. Dispatcher silence - last heartbeat-state.json mutation > SILENCE_S ago
# means no heartbeat has been processed (dispatcher dead, or every gather
# script erroring before set_state).
state_file="${CHASSIS_HOME}/scheduled-tasks/heartbeat-state.json"
if [[ -f "$state_file" ]]; then
    state_err="$(mktemp)"
    # `select(type == "object")` before indexing, because the state file's top
    # level is not uniformly objects - a scalar sibling key (a schema version,
    # a bare timestamp) makes `.[] | .last_checked` abort with "Cannot index
    # number with last_checked". The old form of this line paired that with a
    # blanket `2>/dev/null || echo ""`, so the abort was indistinguishable from
    # "no timestamps yet": last_any came back empty, the silence check below
    # was skipped, and dispatcher_silent_<n>s could never fire. The alarm for a
    # dead dispatcher was itself dead.
    #
    # jq failure is now caught explicitly and reported as its own issue rather
    # than suppressed. It is not `|| echo ""` (which is the bug) and not an
    # unguarded call under `set -e` (which would abort before the JSON contract
    # is emitted, taking every other finding with it). A probe that cannot read
    # the state file does not get to report an all-clear about it.
    if ! last_any=$(jq -r '[.[] | select(type == "object") | .last_checked // empty] | sort | last // empty' "$state_file" 2>"$state_err"); then
        issues+=("heartbeat_state_unreadable")
        last_any=""
        echo "gather-local-health: cannot read $state_file: $(tr '\n' ' ' <"$state_err")" >&2
    fi
    rm -f "$state_err"
    if [[ -n "$last_any" ]]; then
        # macOS `date -j -f` and GNU `date -d`. Try macOS first then fall back.
        last_epoch=$(date -j -f "%Y-%m-%dT%H:%M:%S" "$last_any" +%s 2>/dev/null || \
                     date -d "$last_any" +%s 2>/dev/null || echo 0)
        if [[ "$last_epoch" =~ ^[0-9]+$ ]] && [[ $last_epoch -gt 0 ]]; then
            gap=$(( $(date +%s) - last_epoch ))
            if [[ $gap -gt $SILENCE_S ]]; then
                issues+=("dispatcher_silent_${gap}s")
            fi
        fi
    fi
fi

# Optional customer extension. Hook receives `issues` as a bash array via
# name reference (zsh+bash compatible scoping). Hook can `issues+=("...")`
# to add findings; the JSON emitter below uses the final array.
HEALTH_HOOK="${CHASSIS_HOME}/scheduled-tasks/local-health-hooks.sh"
if [[ -f "$HEALTH_HOOK" ]]; then
    # shellcheck disable=SC1090
    source "$HEALTH_HOOK" || true
fi

count=${#issues[@]}
if [[ $count -eq 0 ]]; then
    issues_json="[]"
else
    issues_json=$(printf '%s\n' "${issues[@]}" | jq -R . | jq -s .)
fi

jq -n \
    --argjson count "$count" \
    --argjson issues "$issues_json" \
    --arg disk "$disk_pct" \
    --arg memory "${avail_mb}MB" \
    '{
        count: $count,
        issues: $issues,
        disk_pct: ($disk | try tonumber catch null),
        available_memory: $memory
    }'
