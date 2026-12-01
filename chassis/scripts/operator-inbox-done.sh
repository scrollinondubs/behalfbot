#!/usr/bin/env bash
# operator-inbox-done.sh - mark one operator-inbox message handled.
#
# Moves $CUSTOMER_HOME/inbox/operator/<id>.md to inbox/operator/done/ and
# appends when it was handled, plus an optional one-line note. A message in
# done/ is never delivered again, which is what makes the operator-inbox
# heartbeat idempotent.
#
# The agent calls this instead of `mv` so it never has to name the inbox
# directory itself: guardrails.sh refuses any agent command that does. This
# helper can only move a message out, never create or change one.
#
# Usage: operator-inbox-done.sh <id> ["<note>"]
# Exit 0 moved, 1 bad usage, 2 no such message.

set -euo pipefail
umask 077

[[ $# -ge 1 && $# -le 2 ]] || { echo "usage: operator-inbox-done.sh <id> [\"<note>\"]" >&2; exit 1; }

ID="$1"
NOTE="${2:-}"

if [[ ! "$ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ || "$ID" == *..* ]]; then
    echo "operator-inbox-done: invalid id '$ID'" >&2
    exit 1
fi
NOTE="${NOTE//$'\n'/ }"
NOTE="${NOTE//$'\r'/ }"

HOME_DIR="${CUSTOMER_HOME:-${HOME}/.behalfbot}"
INBOX="$HOME_DIR/inbox/operator"
SRC="$INBOX/$ID.md"

if [[ -L "$SRC" || ! -f "$SRC" ]]; then
    echo "operator-inbox-done: no message $ID in $INBOX" >&2
    exit 2
fi

mkdir -p "$INBOX/done"
DEST="$INBOX/done/$ID.md"
mv "$SRC" "$DEST"
{
    printf '\n---\nhandled_at: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    [[ -n "$NOTE" ]] && printf 'note: %s\n' "$NOTE"
} >> "$DEST"
echo "done $ID"
