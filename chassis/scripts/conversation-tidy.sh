#!/usr/bin/env bash
# conversation-tidy.sh - keep a long-running bot session's conversation small.
#
# Claude re-reads the whole conversation at every step. A channel session that
# never starts fresh grows towards the model's window (about 1M tokens), and
# then one message after a quiet spell costs the owner several dollars, or a
# large bite of their weekly limit (behalfbot#381). Two things prevent that:
#
#   1. Limit: types "/autocompact 200k", so Claude summarizes the conversation
#      at 200k tokens. It makes no model call and needs no restart. Claude saves
#      it per model, so it is typed again in every new session and after every
#      nightly clear, in case the model changed.
#   2. Nightly: asks the bot to save its notes, and once they are saved types
#      "/clear". The session, its container and its channel stay up.
#
# It does NOT restart anything. These containers run with --rm, and a restart
# deletes every file the bot keeps outside its mounted folders.
#
# Run every few minutes, on the host, by whatever keeps the session alive:
#   conversation-tidy.sh <tmux-session> [--container <name>]
# --container: claude runs in that container, where the customer home is
# /app/customer (managed installs). Without it, claude runs on this host.
#
# Nothing here waits for Claude: each run takes one step and leaves the rest to
# the next one. Keys are only sent to an idle session with an empty input box,
# never to a menu. No notes means no /clear.
#
# Settings, in the customer .env:
#   CONVERSATION_LIMIT=200k     100k or more, written 200k or 200000, or "off"
#   CONVERSATION_CLEAR_HOUR=4   server-time hour, 0 to 23, or "off"
#
# Exit: 0, or 1 for bad arguments. Log: logs/conversation-tidy.log
# Tests: chassis/scripts/test-conversation-tidy.sh

set -uo pipefail
export LC_ALL="${CONVERSATION_LOCALE:-C.UTF-8}"

usage() { echo "usage: conversation-tidy.sh <tmux-session> [--container <name>]" >&2; exit 1; }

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

CUSTOMER="${CUSTOMER_HOME:-$HOME/.behalfbot}"
STATE="$CUSTOMER/state/conversation-tidy-$SESSION"
LOG="$CUSTOMER/logs/conversation-tidy.log"
NOTES="$STATE/notes-saved"
NOTES_FOR_BOT="$NOTES"
[[ -n "$CONTAINER" ]] && NOTES_FOR_BOT="/app/customer/state/conversation-tidy-$SESSION/notes-saved"
SETTLE="${CONVERSATION_SETTLE:-3}"
QUIET="${CONVERSATION_QUIET:-1800}"  # seconds without a change on screen
GIVE_UP=3600                         # seconds to wait for the notes
WINDOW_HOURS=3                       # how long after CLEAR_HOUR it may start
TAG='[nightly tidy]'
ASK="$TAG Your conversation is about to be cleared so it stays small and cheap. Save what you still need to the places your CLAUDE.md names. Put unfinished work and promises to your owner in your MEMORY.md, because it loads by itself in the next conversation, and remove entries there that are done. Do not message anyone about this. When everything is saved, run: touch $NOTES_FOR_BOT"

log() { echo "$(date '+%F %T') $SESSION: $*" >>"$LOG"; }

# KEY=value from the customer .env, without sourcing it.
setting() {
    local v=""
    [[ -r "$CUSTOMER/.env" ]] &&
        v="$(grep -E "^(export )?$1=" "$CUSTOMER/.env" | tail -1 | sed -E "s/^[^=]*=//; s/[[:space:]]+#.*$//; s/[\"'[:space:]]//g")"
    printf '%s' "${v:-$2}"
}

screen() { tmux capture-pane -p -t "$SESSION" "$@" 2>/dev/null; }

# Idle: Claude's input box is at the bottom, empty, with no turn running and no
# dialog open. Dim text in the box is Claude's own suggestion, not typing.
idle() {
    local bottom box
    bottom="$(screen | grep -v '^[[:space:]]*$' | tail -8)"
    [[ -n "$bottom" ]] || return 1
    grep -qiE 'esc to (interrupt|cancel)|enter to (confirm|apply|select)' <<<"$bottom" && return 1
    box="$(screen -e | grep '❯' | tail -1)"
    [[ -n "$box" ]] || return 1
    grep -qE $'\033\\[([0-9;]*;)?2m' <<<"$box" && return 0
    box="$(sed -E $'s/\033\\[[0-9;]*m//g; s/\302\240/ /g; s/❯//' <<<"$box")"
    [[ -z "${box//[[:space:]]/}" ]]
}

# Types one line and presses Enter, unless something opened in between.
send() {
    tmux send-keys -t "$SESSION" -l "$1"
    sleep 1
    if grep -qiE 'esc to cancel|enter to confirm' <<<"$(screen | grep -v '^[[:space:]]*$' | tail -3)"; then
        log "a menu opened while typing, pressed nothing more"
        return 1
    fi
    tmux send-keys -t "$SESSION" Enter
    sleep "$SETTLE"
}

tmux has-session -t "$SESSION" 2>/dev/null || exit 0
mkdir -p "$STATE" "$(dirname "$LOG")"

# How long the conversation has looked the same. The input box and the status
# line under it are left out, since they change on their own.
now="$(date +%s)"
print="$(screen -S -200 | grep -v '^[[:space:]]*$' | awk '{ l[NR] = $0 } END { for (i = 1; i <= NR - 4; i++) print l[i] }' | cksum)"
last_print="" since="$now"
[[ -f "$STATE/screen" ]] && { read -r last_print; read -r since; } <"$STATE/screen"
if [[ "$print" != "$last_print" || ! "$since" =~ ^[0-9]+$ ]]; then
    since="$now"
    printf '%s\n%s\n' "$print" "$since" >"$STATE/screen"
fi

idle || exit 0

# --- 1. limit ------------------------------------------------------------------
LIMIT="$(setting CONVERSATION_LIMIT 200k)"
if [[ "$LIMIT" =~ ^[1-9][0-9]{2,3}k$|^[1-9][0-9]{5,6}$ ]]; then
    want="$LIMIT $(tmux display-message -p -t "$SESSION" '#{session_created}')"
    if [[ "$(cat "$STATE/limit" 2>/dev/null)" != "$want" ]]; then
        send "/autocompact $LIMIT" || exit 0
        if grep -q 'Auto-compact window.* set to' <<<"$(screen)"; then
            echo "$want" >"$STATE/limit"
            if grep -q 'higher-priority override' <<<"$(screen)"; then
                log "conversation limit saved but NOT in effect: CLAUDE_CODE_AUTO_COMPACT_WINDOW, --autocompact or a managed setting overrides it"
            else
                log "conversation limit set to $LIMIT"
            fi
        else
            log "could not confirm the conversation limit, trying again next run"
        fi
        exit 0
    fi
elif [[ "$LIMIT" != off ]]; then
    log "CONVERSATION_LIMIT is not a size of at least 100k or \"off\", ignored"
fi

# --- 2. nightly clear ------------------------------------------------------------
HOUR="$(setting CONVERSATION_CLEAR_HOUR 4)"
[[ "$HOUR" =~ ^([01]?[0-9]|2[0-3])$ ]] || exit 0
done_at="$(cat "$STATE/done" 2>/dev/null)"
[[ "$done_at" =~ ^[0-9]+$ ]] && (( now - done_at < 43200 )) && exit 0
finish_for_today() { echo "$now" >"$STATE/done"; rm -f "$STATE/asked" "$STATE/retried" "$STATE/limit" "$NOTES"; }

if [[ -f "$STATE/asked" ]]; then
    asked_at="$(cat "$STATE/asked")"
    [[ "$asked_at" =~ ^[0-9]+$ ]] || asked_at=0
    if [[ ! -e "$NOTES" ]]; then
        if (( now - asked_at > GIVE_UP )); then
            log "the notes were not saved within an hour, so nothing was cleared"
            finish_for_today
        fi
        exit 0
    fi
    # Anything that arrived after the request is not in the notes.
    after="$(screen -S -2000 | awk -v tag="$TAG" 'index($0, tag) { seen = 1; n = 0; next } /^← / { n++ } END { print seen ? n : "lost" }')"
    if [[ "$after" != 0 ]]; then
        if [[ -e "$STATE/retried" ]]; then
            log "messages keep coming in, leaving the conversation alone tonight"
            finish_for_today
        else
            log "a message came in after the notes were saved, asking again once it is quiet"
            : >"$STATE/retried"
            rm -f "$STATE/asked" "$NOTES"
        fi
        exit 0
    fi
    send "/clear" || exit 0
    if grep -qF "$TAG" <<<"$(screen)"; then
        log "sent /clear but the old conversation is still on screen, please check"
        finish_for_today
        exit 0
    fi
    finish_for_today
    rm -f "$STATE/screen"
    : >"$STATE/fresh"
    log "notes saved, conversation cleared"
    exit 0
fi

hours_past=$(( (10#$(date +%H) - 10#$HOUR + 24) % 24 ))
(( hours_past < WINDOW_HOURS )) || exit 0
(( now - since >= QUIET )) || exit 0

# Nothing was said since the last clear: saving notes again would only cost.
if [[ -e "$STATE/fresh" ]] && ! grep -qE '^(← |● |⏺ )' <<<"$(screen -S -2000)"; then
    finish_for_today
    exit 0
fi

# Out of usage: the request would only run into the limit again, and the owner
# would be told about it every night.
if grep -qE 'hit your .*limit' <<<"$(screen | grep -v '^[[:space:]]*$' | tail -8)"; then
    log "at the usage limit, not asking for notes tonight"
    finish_for_today
    exit 0
fi

rm -f "$NOTES" "$STATE/fresh"
send "$ASK" || exit 0
echo "$now" >"$STATE/asked"
log "asked the bot to save its notes"
