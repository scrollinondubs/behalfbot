#!/usr/bin/env bash
# enable-usage-limit-watch.sh - turn on usage-limit-watch.sh for an install that
# was set up before it existed (behalfbot#379).
#
# Run once on the server as the bot user, from an updated chassis clone:
#   git -C ~/behalfbot pull --ff-only && bash ~/behalfbot/chassis/scripts/enable-usage-limit-watch.sh
#
# Adds one block to ~/<bot>-discord-up.sh, which the install's timer already
# runs every 5 minutes. Keeps the old file as <name>.bak. Does not touch the
# running bot. Safe to run again. Test: chassis/scripts/test-usage-limit-watch.sh

set -uo pipefail

if [[ "$(id -u)" -eq 0 && "${ALLOW_ROOT_FOR_TEST:-}" != 1 ]]; then
    echo "Run this as the bot's user, not root." >&2
    exit 1
fi
WATCH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/usage-limit-watch.sh"
[[ -f "$WATCH" ]] || { echo "usage-limit-watch.sh is missing. Update the chassis first." >&2; exit 1; }

found=0
for up in "$HOME"/*-discord-up.sh; do
    [[ -f "$up" ]] || continue
    found=1
    session="$(basename "$up" -up.sh)"
    if grep -q 'usage-limit-watch.sh' "$up"; then
        echo "$session: already on"
        continue
    fi
    line="$(grep -n 'tmux has-session' "$up" | head -1 | cut -d: -f1)"
    [[ -n "$line" ]] || { echo "$session: no 'tmux has-session' line in $up, not changed" >&2; exit 1; }
    {
        head -n "$((line - 1))" "$up"
        echo "# Close Claude's usage-limit menu once the limit is over, and tell the owner meanwhile."
        echo "if tmux has-session -t $session 2>/dev/null; then bash \"$WATCH\" $session --container $session; fi"
        tail -n "+$line" "$up"
    } >"$up.new"
    if ! bash -n "$up.new"; then
        rm -f "$up.new"
        echo "$session: the edited script did not parse, not changed" >&2
        exit 1
    fi
    chmod 755 "$up.new"
    cp -p "$up" "$up.bak" && mv "$up.new" "$up" || exit 1
    echo "$session: on"
done
[[ "$found" -eq 1 ]] || { echo "No *-discord-up.sh in $HOME. Is this the bot's user?" >&2; exit 1; }
