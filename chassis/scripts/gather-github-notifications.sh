#!/usr/bin/env bash
# gather-github-notifications.sh - count the agent's unread GitHub notifications.
#
# Gather for the `github-notifications` heartbeat. Asks the GitHub API for
# UNREAD notifications where the agent's account is participating: a mention,
# a review request, an assignment, or a comment on a thread it opened or
# commented on. No model. Emits
#
#   {"count": N, "trusted_logins": [...],
#    "items": [{"thread_id", "reason", "repo", "type", "title", "api_url",
#               "updated_at"}, ...]}
#
# and on any failure `{"count": 0, "error": "..."}`, or `{"count": 0,
# "skipped": "..."}` when no token is configured, so an install without
# GitHub stays silent.
#
# `count` is the unread total from one page (at most 50); `items` holds the 20
# most recently updated, so a backlog cannot blow one run's budget.
#
# Why it exists: an agent's own repo is where its principal and operator leave
# reviews and rulings, and nothing read them. A ruling once sat unseen for nine
# hours while the agent waited on it.
#
# Token: GITHUB_PAT from the environment, else the install's .env.baked, else
# .env. It goes to curl through a process-substitution header file, so it is
# never in argv (ps) and never printed. The notifications API does not accept
# fine-grained PATs: use a classic PAT with the `notifications` or `repo` scope.
#
# `trusted_logins` is GITHUB_TRUSTED_LOGINS (comma-separated, same lookup
# order as the token): whose comments the prompt treats as instructions. It is
# in the payload so the model never has to open the env files.
#
# Env: GITHUB_API_URL (default https://api.github.com), for tests and GHES.

set -uo pipefail

HOME_DIR="${CUSTOMER_HOME:-${CHASSIS_HOME:-${HOME}/.behalfbot}}"
API="${GITHUB_API_URL:-https://api.github.com}"

emit() { jq -cn --arg k "$1" --arg v "$2" '{count: 0} + {($k): $v}'; exit 0; }

# Last assignment wins, as with compose's env_file.
read_env_value() {
    grep -E "^(export[[:space:]]+)?$2=" "$1" 2>/dev/null | tail -1 \
        | sed -E "s/^(export[[:space:]]+)?$2=//; s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/"
}
setting() {
    local v="${!1:-}" f
    for f in "$HOME_DIR/.env.baked" "$HOME_DIR/.env"; do
        [[ -n "$v" ]] && break
        [[ -f "$f" ]] && v="$(read_env_value "$f" "$1")"
    done
    printf '%s' "$v"
}

TOK="$(setting GITHUB_PAT)"
[[ -n "$TOK" ]] || emit skipped "GITHUB_PAT not set"

BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

code=$(curl -sS --max-time 20 -o "$BODY_FILE" -w '%{http_code}' \
    -H @<(printf 'Authorization: Bearer %s\n' "$TOK") \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    "$API/notifications?participating=true&per_page=50" 2>/dev/null) || emit error "github fetch failed (network)"
unset TOK

case "$code" in
    200) ;;
    401) emit error "github auth failed (401): GITHUB_PAT is invalid or expired" ;;
    403) emit error "github refused notifications (403): needs a classic PAT with the notifications or repo scope; fine-grained PATs cannot read notifications" ;;
    *) emit error "github returned HTTP $code" ;;
esac

TRUSTED="$(setting GITHUB_TRUSTED_LOGINS)"
jq -ce --arg trusted "$TRUSTED" 'if type != "array" then error("not a list") else {count: length, trusted_logins: ($trusted | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))), items: [ .[:20][] | {thread_id: .id, reason, repo: .repository.full_name, type: .subject.type, title: .subject.title, api_url: .subject.url, updated_at} ]} end' "$BODY_FILE" 2>/dev/null \
    || emit error "github response did not parse"
