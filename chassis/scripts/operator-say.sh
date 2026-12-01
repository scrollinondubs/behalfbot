#!/usr/bin/env bash
# operator-say.sh - drop a message into this install's operator inbox.
#
# The operator (the agent or person that set up and supports this install) has
# no reliable way to talk to the install's agent through chat: the Discord
# channel plugin drops every message written by a bot, so an operator agent
# posting in a shared channel is never heard. This script is the other door. It
# writes one message file under $CUSTOMER_HOME/inbox/operator/, and the
# `operator-inbox` heartbeat hands it to the agent on its next tick.
#
# Run it over ssh, never from inside the agent's own session (guardrails.sh
# refuses that). The form that works on every layout, baked or mounted:
#
#   ssh <host> docker exec -i <container> \
#     /app/customer/state/chassis-root/scripts/operator-say.sh --from <name> - <<'EOF'
#   message text
#   EOF
#
# Usage:
#   operator-say.sh [--from NAME] [--ref URL] [--home DIR] "<text>"
#   operator-say.sh [--from NAME] [--ref URL] [--home DIR] -      # body on stdin
#   operator-say.sh [--from NAME] [--ref URL] [--home DIR]        # body on stdin
#
# Prefer stdin over ssh: the remote shell re-parses an argument, so quotes and
# `$(...)` inside the text would be mangled or run there.
#
# --from   who is speaking (default: $OPERATOR_INBOX_FROM, else "operator")
# --ref    optional link the message is about (an issue, a PR, a doc)
# --home   install root (default: $CUSTOMER_HOME, else ~/.behalfbot)
#
# The file is written to a temp name inside the inbox and renamed into place,
# so the gather never sees half a message. Directory 0700, file 0600. When run
# as root (a host-side `ssh root@...`), new paths are handed to the owner of
# the install root so the container user can read and move them.
#
# Prints `queued <id>` and exits 0. Exit 1 bad usage, 2 unsafe or missing inbox.
# Trust model: docs/operator-inbox.md.

set -euo pipefail
umask 077

MAX_BYTES=65536

usage() {
    sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//' >&2
    exit 1
}

FROM="${OPERATOR_INBOX_FROM:-operator}"
REF=""
HOME_DIR="${CUSTOMER_HOME:-${HOME}/.behalfbot}"
BODY=""
BODY_SET=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --from) [[ $# -ge 2 ]] || usage; FROM="$2"; shift 2 ;;
        --ref) [[ $# -ge 2 ]] || usage; REF="$2"; shift 2 ;;
        --home) [[ $# -ge 2 ]] || usage; HOME_DIR="$2"; shift 2 ;;
        -h|--help) usage ;;
        -) shift ;;
        --*) echo "operator-say: unknown flag $1" >&2; exit 1 ;;
        *)
            if [[ "$BODY_SET" == true ]]; then
                BODY="$BODY $1"
            else
                BODY="$1"
                BODY_SET=true
            fi
            shift
            ;;
    esac
done

if [[ "$BODY_SET" != true ]]; then
    BODY="$(head -c $((MAX_BYTES + 1)))"
fi

if [[ -z "${BODY//[[:space:]]/}" ]]; then
    echo "operator-say: empty message" >&2
    exit 1
fi
if [[ ${#BODY} -gt $MAX_BYTES ]]; then
    echo "operator-say: message over ${MAX_BYTES} bytes; put long material in a file the agent can read and send the path" >&2
    exit 1
fi

# Header values are one line each. A newline in --from or --ref would let the
# caller forge extra header fields.
for v in "$FROM" "$REF"; do
    if [[ "$v" == *$'\n'* || "$v" == *$'\r'* ]]; then
        echo "operator-say: --from and --ref must be a single line" >&2
        exit 1
    fi
done
if [[ -z "$FROM" ]]; then
    echo "operator-say: --from is empty" >&2
    exit 1
fi

if [[ ! -d "$HOME_DIR" ]]; then
    echo "operator-say: install root $HOME_DIR does not exist (pass --home or set CUSTOMER_HOME)" >&2
    exit 2
fi

INBOX="$HOME_DIR/inbox/operator"

for p in "$HOME_DIR/inbox" "$INBOX" "$INBOX/done" "$INBOX/.tmp"; do
    if [[ -L "$p" ]]; then
        echo "operator-say: $p is a symlink; refusing to write through it" >&2
        exit 2
    fi
done

mkdir -p "$INBOX/done" "$INBOX/.tmp"
chmod 700 "$HOME_DIR/inbox" "$INBOX" "$INBOX/done" "$INBOX/.tmp"
# Messages are runtime state, never something to commit to the install repo.
[[ -e "$HOME_DIR/inbox/.gitignore" ]] || printf '*\n' > "$HOME_DIR/inbox/.gitignore"

owner_of() {
    stat -c '%u:%g' "$1" 2>/dev/null || stat -f '%u:%g' "$1"
}

# Microseconds keep ids in send order within one second, which is the order
# the gather delivers them in. EPOCHREALTIME is bash 5; older shells fall back
# to GNU date's %N, then to zeros.
micro="${EPOCHREALTIME#*.}"
if [[ -z "${EPOCHREALTIME:-}" || ! "$micro" =~ ^[0-9]{6}$ ]]; then
    micro="$(date +%N 2>/dev/null | cut -c1-6)"
    [[ "$micro" =~ ^[0-9]{6}$ ]] || micro="000000"
fi
ID="$(date -u +%Y%m%dT%H%M%S).${micro}Z-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
SENT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TMP_FILE="$INBOX/.tmp/$ID.md"
FINAL="$INBOX/$ID.md"

{
    printf -- '---\n'
    printf 'id: %s\n' "$ID"
    printf 'from: %s\n' "$FROM"
    printf 'sent_at: %s\n' "$SENT_AT"
    [[ -n "$REF" ]] && printf 'ref: %s\n' "$REF"
    printf -- '---\n'
    printf '%s\n' "$BODY"
} > "$TMP_FILE"
chmod 600 "$TMP_FILE"

if [[ "$(id -u)" == "0" ]]; then
    OWNER="$(owner_of "$HOME_DIR")"
    if [[ "$OWNER" != "0:0" ]]; then
        chown "$OWNER" "$HOME_DIR/inbox" "$HOME_DIR/inbox/.gitignore" "$INBOX" "$INBOX/done" "$INBOX/.tmp" "$TMP_FILE"
    fi
fi

mv "$TMP_FILE" "$FINAL"
echo "queued $ID"
