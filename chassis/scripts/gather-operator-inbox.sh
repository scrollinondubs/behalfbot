#!/usr/bin/env bash
# gather-operator-inbox.sh - count undelivered operator-inbox messages.
#
# Gather for the `operator-inbox` heartbeat. No model, no network: a directory
# listing and a jq pass. Emits
#
#   {"count": N, "items": [{"id", "from", "sent_at", "ref", "body"}, ...]}
#
# with the message bodies inline, so the agent never has to open the inbox
# directory itself (guardrails.sh refuses agent commands that name it).
# `count` is every waiting message; `items` holds the oldest MAX_ITEMS.
#
# Only top-level `*.md` regular files count. Dotfiles, the .tmp/ staging dir,
# done/, and symlinks are ignored. If the inbox is a symlink or writable by
# group or others, nothing is delivered and `error` says why: a message the
# install cannot trust is worse than a late one. operator-say.sh refuses the
# same states at send time, so the sender hears about it.
#
# Always exits 0 with JSON, per the gather contract.

set -uo pipefail

HOME_DIR="${CUSTOMER_HOME:-${CHASSIS_HOME:-${HOME}/.behalfbot}}"
INBOX="$HOME_DIR/inbox/operator"
MAX_ITEMS="${OPERATOR_INBOX_MAX_ITEMS:-10}"
MAX_BODY="${OPERATOR_INBOX_MAX_BODY:-16000}"

emit_error() {
    jq -cn --arg e "$1" '{count: 0, error: $e}'
    exit 0
}

if [[ ! -e "$INBOX" && ! -L "$INBOX" ]]; then
    echo '{"count":0}'
    exit 0
fi

for p in "$HOME_DIR/inbox" "$INBOX"; do
    [[ -L "$p" ]] && emit_error "$p is a symlink; refusing to deliver"
done
[[ -d "$INBOX" ]] || emit_error "$INBOX is not a directory"

mode_of() {
    stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}
mode="$(mode_of "$INBOX")"
if [[ -z "$mode" ]] || (( (8#$mode & 8#022) != 0 )); then
    emit_error "$INBOX is group- or world-writable (mode $mode); chmod 700 it"
fi

files=()
while IFS= read -r f; do
    files+=("$f")
done < <(find "$INBOX" -mindepth 1 -maxdepth 1 -type f -name '*.md' ! -name '.*' 2>/dev/null | LC_ALL=C sort)

total=${#files[@]}
if [[ $total -eq 0 ]]; then
    echo '{"count":0}'
    exit 0
fi

# Front-matter is the block between the first two `---` lines. Header fields
# are read only from there, so a body line like `from: someone` changes nothing.
header_field() {
    awk -v k="$2" '
        NR == 1 && $0 == "---" { inh = 1; next }
        inh && $0 == "---" { exit }
        inh && index($0, k ": ") == 1 { print substr($0, length(k) + 3); exit }
    ' "$1"
}
body_of() {
    awk '
        NR == 1 && $0 == "---" { inh = 1; next }
        inh && $0 == "---" { inh = 0; started = 1; next }
        NR == 1 { started = 1 }
        started { print }
    ' "$1" | head -c "$MAX_BODY"
}

items='[]'
n=0
for f in "${files[@]}"; do
    [[ $n -ge $MAX_ITEMS ]] && break
    id="$(basename "$f" .md)"
    item=$(jq -cn \
        --arg id "$id" \
        --arg from "$(header_field "$f" from)" \
        --arg sent_at "$(header_field "$f" sent_at)" \
        --arg ref "$(header_field "$f" ref)" \
        --arg body "$(body_of "$f")" \
        '{id: $id, from: $from, sent_at: $sent_at, ref: $ref, body: $body}') || continue
    items=$(jq -c --argjson it "$item" '. + [$it]' <<<"$items")
    n=$((n + 1))
done

jq -cn --argjson count "$total" --argjson items "$items" '{count: $count, items: $items}'
