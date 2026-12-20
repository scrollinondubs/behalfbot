#!/usr/bin/env bash
# enable-conversation-tidy.sh - keep the conversation small on an install that
# was set up before conversation-tidy.sh existed (behalfbot#381).
#
# Run once on the server as the bot user, from an updated chassis clone:
#   git -C ~/behalfbot pull --ff-only && bash ~/behalfbot/chassis/scripts/enable-conversation-tidy.sh
#
# Adds one block to ~/<bot>-discord-up.sh, which the install's timer already
# runs every 5 minutes. Keeps the old file as <name>.bak-tidy. Does not restart
# the bot: the running session gets the limit at the next timer run that finds
# it idle. Safe to run again. Test: chassis/scripts/test-conversation-tidy.sh

set -uo pipefail

if [[ "$(id -u)" -eq 0 && "${ALLOW_ROOT_FOR_TEST:-}" != 1 ]]; then
    echo "Run this as the bot's user, not root." >&2
    exit 1
fi
TIDY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/conversation-tidy.sh"
[[ -f "$TIDY" ]] || { echo "conversation-tidy.sh is missing. Update the chassis first." >&2; exit 1; }

found=0
for up in "$HOME"/*-discord-up.sh; do
    [[ -f "$up" ]] || continue
    found=1
    session="$(basename "$up" -up.sh)"
    if grep -q 'conversation-tidy.sh' "$up"; then
        echo "$session: already on"
        continue
    fi
    line="$(grep -n 'tmux has-session' "$up" | head -1 | cut -d: -f1)"
    [[ -n "$line" ]] || { echo "$session: no 'tmux has-session' line in $up, not changed" >&2; exit 1; }
    {
        head -n "$((line - 1))" "$up"
        echo "# Keep the conversation small, so messages stay cheap: a size limit, and a nightly clear."
        echo "if tmux has-session -t $session 2>/dev/null; then bash \"$TIDY\" $session --container $session; fi"
        tail -n "+$line" "$up"
    } >"$up.new"
    if ! bash -n "$up.new"; then
        rm -f "$up.new"
        echo "$session: the edited script did not parse, not changed" >&2
        exit 1
    fi
    chmod 755 "$up.new"
    cp -p "$up" "$up.bak-tidy" && mv "$up.new" "$up" || exit 1
    echo "$session: on"
done
[[ "$found" -eq 1 ]] || { echo "No *-discord-up.sh in $HOME. Is this the bot's user?" >&2; exit 1; }
