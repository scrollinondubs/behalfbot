#!/usr/bin/env bash
# usage-limit-watch.sh - get a bot session out of Claude's usage-limit menu.
#
# When a session hits the plan's limit, Claude Code opens a menu ("What do you
# want to do?" / "Stop and wait for limit to reset"). It holds the input, so
# every channel message queues behind it: after the limit resets, and even
# after the owner buys credits, the bot stays silent while tmux, claude and the
# channel plugin all look healthy (behalfbot#379).
#
# Run every few minutes, on the host, by whatever keeps the session alive:
#   usage-limit-watch.sh <tmux-session> [--container <name>]
# --container: claude runs in that container (managed installs). Without it,
# claude runs on this host.
#
# While the menu is showing:
#   1. Ask Claude one tiny question in a separate process. The answer says
#      whether the limit is over. That covers a reset and added credits alike,
#      without parsing dates. Only a question that gets through costs anything
#      (about USD 0.02).
#   2. Still at the limit: tell the owner once why the bot is quiet, from
#      outside the stuck session.
#   3. Limit over: press Escape, which closes the menu. If the session then
#      sits idle, ask it to answer what it missed.
#
# It NEVER presses Enter or a number while a menu is open: options 3 and 4 add
# funds and upgrade the plan.
#
# Exit: 0 no menu, or menu closed. 10 still at the limit. 11 the menu would not
# close. 1 bad arguments. Tests: chassis/scripts/test-usage-limit-watch.sh

set -uo pipefail

usage() { echo "usage: usage-limit-watch.sh <tmux-session> [--container <name>]" >&2; exit 1; }

SESSION="${1:-}"
[[ -n "$SESSION" && "$SESSION" != --* ]] || usage
shift
CONTAINER=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --container) [[ -n "${2:-}" ]] || usage; CONTAINER="$2"; shift 2 ;;
        *) usage ;;
    esac
done

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CUSTOMER="${CUSTOMER_HOME:-$HOME/.behalfbot}"
# TOLD: when the owner was last told, and for which reset time.
# OPEN: exists while the limit the owner was told about still holds the session.
TOLD="$CUSTOMER/state/usage-limit-$SESSION.told"
OPEN="$CUSTOMER/state/usage-limit-$SESSION.open"
LOG="$CUSTOMER/logs/usage-limit-watch.log"
SETTLE="${USAGE_LIMIT_SETTLE:-10}"
NUDGE='[automatic message] The Claude usage limit is over. Please answer any messages above that you have not replied to yet.'

log() { echo "$(date '+%F %T') $SESSION: $*" >>"$LOG"; }

run_claude_side() {
    if [[ -n "$CONTAINER" ]]; then docker exec -i "$CONTAINER" "$@"; else "$@"; fi
}

# The menu owns the bottom of the screen: its last line is the key hint. The
# same words quoted in a chat reply have the input box under them instead.
menu_open() {
    local bottom
    bottom="$(tmux capture-pane -p -t "$SESSION" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -12)"
    [[ "$(tail -1 <<<"$bottom")" == *"Esc to cancel"* ]] && grep -q 'Stop and wait for limit to reset' <<<"$bottom"
}

# "You've hit your weekly limit · resets Dec 21, 11am (UTC) · ..." -> "Dec 21, 11am (UTC)"
reset_text() {
    tmux capture-pane -p -t "$SESSION" -S -200 2>/dev/null | grep -E 'hit your .*limit' | tail -1 |
        sed -nE 's/.*resets ([^·]+).*/\1/p' | sed -E 's/[[:space:]]+$//'
}

# --safe-mode matters: without it this process would load the channel plugin
# and open a second connection with the bot's token. Dropping the API key keeps
# the question on the subscription the session uses.
limit_over() {
    local answer limiter=()
    command -v timeout >/dev/null && limiter=(timeout 90)
    [[ ${#limiter[@]} -eq 0 ]] && command -v gtimeout >/dev/null && limiter=(gtimeout 90)
    # The question goes before --tools, which takes every word after it.
    local cmd=(env -u ANTHROPIC_API_KEY claude -p "Reply with the single word READY"
        --safe-mode --no-session-persistence --tools "")
    [[ -n "$CONTAINER" ]] && cmd=(docker exec -i "$CONTAINER" "${cmd[@]}")
    answer="$(${limiter[@]+"${limiter[@]}"} "${cmd[@]}" </dev/null 2>/dev/null)" || return 1
    [[ "$answer" == *READY* ]]
}

tell_owner() {
    local when text now told_at=0 told_when=""
    [[ -e "$OPEN" ]] && return 0
    when="$(reset_text)"
    now="$(date +%s)"
    if [[ -f "$TOLD" ]]; then
        { read -r told_at; read -r told_when; } <"$TOLD"
        [[ "$told_at" =~ ^[0-9]+$ ]] || told_at=0
    fi
    # Credits that run out within the hour reopen the same limit. Once is enough.
    [[ "$told_when" == "$when" && $((now - told_at)) -lt 3600 ]] && return 0

    text="I've reached my Claude usage limit, so I can't answer right now."
    [[ -n "$when" ]] && text+=" It resets $when."
    text+=" Your messages are saved, and I'll reply once it's over. If you can't wait, add usage credits in Claude under Settings > Usage and I'll pick up within a few minutes."
    if run_claude_side bash -s -- "$text" <"$DIR/owner-notice.sh" >>"$LOG" 2>&1; then
        printf '%s\n%s\n' "$now" "$when" >"$TOLD"
        : >"$OPEN"
        log "at the limit, owner told (resets ${when:-unknown})"
    else
        log "at the limit, owner could NOT be told, trying again next run"
    fi
}

tmux has-session -t "$SESSION" 2>/dev/null || exit 0
if ! menu_open; then
    rm -f "$OPEN"
    exit 0
fi
mkdir -p "$(dirname "$LOG")" "$(dirname "$TOLD")"

if ! limit_over; then
    tell_owner
    exit 10
fi

# The question took a moment, so look again: never send keys on a stale view.
menu_open || exit 0
tmux send-keys -t "$SESSION" Escape
sleep "$SETTLE"
if menu_open; then
    log "limit is over but the menu did not close"
    exit 11
fi
rm -f "$OPEN"

# Queued messages start a turn by themselves. The message that hit the limit
# does not, so wake a session that stayed idle.
if [[ "$(tmux capture-pane -p -t "$SESSION" 2>/dev/null)" == *"esc to interrupt"* ]]; then
    log "limit over, menu closed, session is working through its queue"
    exit 0
fi
tmux send-keys -t "$SESSION" -l "$NUDGE"
sleep 1
if menu_open; then
    log "limit over, but the menu came back before the session could be woken"
    exit 11
fi
tmux send-keys -t "$SESSION" Enter
log "limit over, menu closed, asked the idle session to catch up"
