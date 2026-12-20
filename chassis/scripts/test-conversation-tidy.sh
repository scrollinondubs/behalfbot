#!/usr/bin/env bash
# Tests conversation-tidy.sh and enable-conversation-tidy.sh against a real
# tmux session running a fake Claude screen. Screen text is copied from Claude
# Code 2.1.333, the version the chassis image runs. Every case gets its own
# folder under one mktemp folder, which is left for the system to clean up.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(mktemp -d)"
export TMUX_TMPDIR="$ROOT" HOME="$ROOT/home" CONVERSATION_SETTLE=1 CONVERSATION_QUIET=0
unset TMUX
mkdir -p "$HOME"
trap 'tmux kill-server 2>/dev/null' EXIT
CASE=0

PASS=0 FAIL=0
check() { if eval "$2"; then PASS=$((PASS + 1)); echo "  ok   $1"; else FAIL=$((FAIL + 1)); echo "  FAIL $1"; fi; }

cat >"$ROOT/screen.py" <<'E'
"""Fake Claude screen. Lines typed are logged to $T/typed. $T/say appends a line
to the conversation; $T/mode sets busy, menu, typing or suggestion."""
import os, select, sys, tty
T = sys.argv[1]
tty.setraw(0)
talk, box = ["← discord · zoe: hello", "⏺ Hi Zoe"], ""
def mode():
    try: return open(f"{T}/mode").read().strip()
    except OSError: return ""
def draw():
    m = mode()
    out = ["\033[H\033[2J\033[3J" + talk[0]] + talk[1:] + ["────────"]
    if m == "menu":
        out += ["  What do you want to do?", "  ❯ 1. Stop and wait for limit to reset", "  Enter to confirm · Esc to cancel"]
    else:
        shown = {"typing": "half a tho", "suggestion": "\033[2mcheck the calendar\033[0m"}.get(m, box)
        out += ["❯\u00a0" + shown, "────────", "  ⏵⏵ bypass permissions on (shift+tab to cycle)" + (" · esc to interrupt" if m == "busy" else "")]
    os.write(1, "\r\n".join(out).encode())
draw(); last = mode()
while True:
    r, _, _ = select.select([0], [], [], 0.1)
    if r:
        box += os.read(0, 65536).decode()
        if box.endswith("\r"):
            line, box = box[:-1], ""
            with open(f"{T}/typed", "a") as f: f.write(line + "\n")
            if line == "/clear" and not os.path.exists(f"{T}/no-clear"): talk = ["❯ /clear"]
            elif line.startswith("/autocompact"): talk += ["❯ " + line, "  ⎿  Auto-compact window for Opus 5.5 set to 200k tokens" + (", but a higher-priority override is active (1m tokens)" if os.path.exists(f"{T}/override") else "")]
            elif line != "/clear": talk += ["❯ " + line, "⏺ Saved."]
        draw()
    if os.path.exists(f"{T}/say"):
        talk.append(open(f"{T}/say").read().strip()); os.unlink(f"{T}/say"); draw()
    if mode() != last: last = mode(); draw()
E

hour() { echo $(( 10#$(date +%H) )); }
open_screen() {
    tmux kill-session -t bot 2>/dev/null
    tmux new-session -d -s bot -x 200 -y 50 "python3 '$ROOT/screen.py' '$T'"
    for _ in $(seq 50); do [[ "$(tmux capture-pane -p -t bot)" == *bypass* ]] && return; sleep 0.1; done
}
start() {
    CASE=$((CASE + 1)); T="$ROOT/$CASE"; export CUSTOMER_HOME="$T/cust"
    STATE="$CUSTOMER_HOME/state/conversation-tidy-bot"
    mkdir -p "$CUSTOMER_HOME"
    printf 'CONVERSATION_CLEAR_HOUR=%s\n' "${1:-$(hour)}" >"$CUSTOMER_HOME/.env"
    open_screen
}
mode() { echo "$1" >"$T/mode"; sleep 0.5; }
say() { echo "$1" >"$T/say.tmp"; mv "$T/say.tmp" "$T/say"; sleep 0.5; }
tidy() { bash "$SRC/conversation-tidy.sh" bot "$@"; }
typed() { cat "$T/typed" 2>/dev/null; }
count() { typed | grep -c -- "$1"; }
logged() { grep -q "$1" "$CUSTOMER_HOME/logs/conversation-tidy.log" 2>/dev/null; }
next_night() { echo $(( $(date +%s) - 86400 )) >"$STATE/done"; }

echo "1. the limit is typed once per session"
start off; tidy; tidy; tidy
check "one /autocompact 200k, nothing else" '[[ "$(typed)" == "/autocompact 200k" ]]'
sleep 1.1; open_screen; tidy
check "typed again in a new session" '[[ "$(count autocompact)" == 2 ]]'
start off; echo 'CONVERSATION_LIMIT="300k" # bigger' >>"$CUSTOMER_HOME/.env"; tidy
check "the owner can change it" '[[ "$(typed)" == "/autocompact 300k" ]]'
start off; echo 'CONVERSATION_LIMIT=off' >>"$CUSTOMER_HOME/.env"; tidy
check "or turn it off" '[[ -z "$(typed)" ]]'
start off; echo 'CONVERSATION_LIMIT=50k' >>"$CUSTOMER_HOME/.env"; tidy
check "a size Claude would refuse is not typed" '[[ -z "$(typed)" ]] && logged "ignored"'

start off; touch "$T/override"; tidy; tidy
check "says so when another setting wins, without retyping" '[[ "$(count autocompact)" == 1 ]] && logged "NOT in effect"'

echo "2. never types into a busy or blocked screen"
for m in busy menu typing; do start; mode $m; tidy; check "$m: nothing typed" '[[ -z "$(typed)" ]]'; done
start off; mode suggestion; tidy
check "a dim suggestion counts as an empty box" '[[ "$(count autocompact)" == 1 ]]'

echo "3. nightly: notes first, then clear"
start; tidy; tidy
check "asks for notes, and names the file to touch" '[[ "$(count "nightly tidy.*touch $STATE/notes-saved")" == 1 ]]'
tidy; tidy
check "no notes: waits, no /clear" '[[ "$(count "^/clear")" == 0 && "$(count "nightly tidy")" == 1 ]]'
touch "$STATE/notes-saved"; tidy
check "notes saved: clears" '[[ "$(count "^/clear")" == 1 ]] && logged "conversation cleared"'
tidy; tidy; tidy
check "once a night, then only the limit again" '[[ "$(count "nightly tidy")" == 1 && "$(count "^/clear")" == 1 && "$(count autocompact)" == 2 ]]'
next_night; tidy; tidy
check "next night, nothing said since: no request" '[[ "$(count "nightly tidy")" == 1 ]]'
say "← discord · zoe: morning"; next_night; tidy; tidy; tidy
check "next night after a chat: asks again" '[[ "$(count "nightly tidy")" == 2 ]]'

echo "4. a message after the request is not lost"
start; tidy; tidy; say "← discord · zoe: one more thing"; touch "$STATE/notes-saved"; tidy
check "does not clear" '[[ "$(count "^/clear")" == 0 ]] && logged "asking again"'
tidy; check "asks once more" '[[ "$(count "nightly tidy")" == 2 ]]'
say "← discord · zoe: and another"; touch "$STATE/notes-saved"; tidy; tidy; tidy
check "then leaves it for tonight" '[[ "$(count "^/clear")" == 0 && "$(count "nightly tidy")" == 2 ]] && logged "alone tonight"'

echo "5. notes never saved"
start; tidy; tidy; echo $(( $(date +%s) - 4000 )) >"$STATE/asked"; tidy; tidy; tidy
check "gives up after an hour without clearing" '[[ "$(count "^/clear")" == 0 && "$(count "nightly tidy")" == 1 ]] && logged "nothing was cleared"'

echo "6. only at night and only when quiet"
start $(( ($(hour) + 4) % 24 )); tidy; tidy; tidy
check "outside the hours: no request" '[[ "$(count "nightly tidy")" == 0 ]]'
start; tidy; CONVERSATION_QUIET=600 tidy; CONVERSATION_QUIET=600 tidy
check "recent talk: no request" '[[ "$(count "nightly tidy")" == 0 ]]'

start; say "  ⎿  You've hit your weekly limit · resets Dec 21, 11am (UTC)"; tidy; tidy; tidy
check "out of usage: no request" '[[ "$(count "nightly tidy")" == 0 ]] && logged "at the usage limit"'

echo "7. a /clear that does not clear is tried once"
start; tidy; tidy; touch "$STATE/notes-saved" "$T/no-clear"; tidy; tidy; tidy
check "one /clear and a log line" '[[ "$(count "^/clear")" == 1 ]] && logged "please check"'

echo "8. container, arguments, missing session"
start; tidy --container bot; tidy --container bot
check "container: the bot gets the path it can see" '[[ "$(count "touch /app/customer/state/conversation-tidy-bot/notes-saved")" == 1 ]]'
bash "$SRC/conversation-tidy.sh" 2>/dev/null; rc=$?
check "no arguments: exits 1" '[[ $rc -eq 1 ]]'
bash "$SRC/conversation-tidy.sh" nosuch; rc=$?
check "missing session: exits 0" '[[ $rc -eq 0 ]]'

echo "9. turning it on for an older install"
export ALLOW_ROOT_FOR_TEST=1
up="$HOME/bot-discord-up.sh"
# The shape of a hand-run install that already has the usage-limit watch.
cat >"$up" <<E
#!/bin/bash
cd "$ROOT" || exit 1
# Close Claude's usage-limit menu once the limit is over, and tell the owner meanwhile.
if tmux has-session -t bot-discord 2>/dev/null; then true; fi
if tmux has-session -t bot-discord 2>/dev/null && true; then exit 0; fi
tmux kill-session -t bot-discord 2>/dev/null
echo started >>"$ROOT/started"
E
out="$(bash "$SRC/enable-conversation-tidy.sh" 2>&1)"; rc=$?
check "exits 0 and says so" '[[ $rc -eq 0 && "$out" == "bot-discord: on" ]]'
cp "$up" "$ROOT/once"; out="$(bash "$SRC/enable-conversation-tidy.sh" 2>&1)"
check "second run changes nothing" '[[ "$out" == "bot-discord: already on" ]] && cmp -s "$ROOT/once" "$up"'
bash "$up"
check "still starts a missing session" '[[ "$(wc -l <"$ROOT/started")" -eq 1 ]]'
start off; tmux rename-session -t bot bot-discord; bash "$up"
check "limits a running one, and does not start another" '[[ "$(count autocompact)" == 1 && "$(wc -l <"$ROOT/started")" -eq 1 ]]'
HOME="$ROOT/nobody" bash "$SRC/enable-conversation-tidy.sh" 2>/dev/null; rc=$?
check "wrong user: exits 1" '[[ $rc -eq 1 ]]'

echo; echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
