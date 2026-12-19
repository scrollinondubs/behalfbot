#!/usr/bin/env bash
# owner-notice.sh <text> - message the install's owner where they talk to the bot.
#
# For notices the bot cannot send itself. Self-contained, so it can be piped
# into an older image:
#   docker exec -i <container> bash -s -- "<text>" < owner-notice.sh
#
# Discord installs: a DM to INSTALLER_DISCORD_USER_ID, so it reaches their
# phone. Matrix installs, or when the DM fails: alert-post.sh dm. Last resort:
# BRIEFINGS_WEBHOOK_URL. Prints the route used, never a value. Exit 3 when
# nothing got through.

set -uo pipefail
TEXT="${1:?usage: owner-notice.sh <text>}"
API="${DISCORD_API_BASE:-https://discord.com/api/v10}"
ROOT="${CUSTOMER_HOME:-/app/customer}"
[[ -d "$ROOT" ]] || ROOT="$HOME/.behalfbot"

# Fill in only what the environment does not already have.
for f in "$ROOT/.env.baked" "$ROOT/.env" "$HOME/.claude/channels/discord/.env"; do
    [[ -f "$f" ]] || continue
    for v in DISCORD_BOT_TOKEN INSTALLER_DISCORD_USER_ID CHASSIS_ALERT_TRANSPORT BRIEFINGS_WEBHOOK_URL; do
        [[ -n "${!v:-}" ]] && continue
        val="$(sed -nE "s/^(export )?$v=//p" "$f" | tail -1 | sed -E "s/^[\"'](.*)[\"']\$/\1/")"
        [[ -n "$val" && "$val" != *'$'* ]] && export "$v=$val"
    done
done

json() { python3 -c 'import json,sys; print(json.dumps({sys.argv[1]: sys.argv[2]}))' "$1" "$2"; }

# curl reads the token and the webhook URL from a file descriptor, so neither
# shows up in the process list.
discord() {
    curl -fsS -m 20 -K <(printf 'header = "Authorization: Bot %s"\n' "$DISCORD_BOT_TOKEN") \
        -H 'Content-Type: application/json' -d "$2" "$API$1" 2>/dev/null
}

dm_owner() {
    [[ -n "${DISCORD_BOT_TOKEN:-}" && "${INSTALLER_DISCORD_USER_ID:-}" =~ ^[0-9]{15,21}$ ]] || return 1
    local channel
    channel="$(discord /users/@me/channels "$(json recipient_id "$INSTALLER_DISCORD_USER_ID")" |
        python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' 2>/dev/null)" || return 1
    [[ "$channel" =~ ^[0-9]+$ ]] || return 1
    discord "/channels/$channel/messages" "$(json content "$TEXT")" >/dev/null
}

alert_post() {
    local s
    for s in "$ROOT/state/chassis-root/scripts/alert-post.sh" /app/chassis/scripts/alert-post.sh \
        "${CHASSIS_HOME:-/nonexistent}/chassis/scripts/alert-post.sh"; do
        [[ -f "$s" ]] || continue
        bash "$s" dm "$TEXT" >/dev/null 2>&1
        return
    done
    return 1
}

webhook() {
    [[ -n "${BRIEFINGS_WEBHOOK_URL:-}" ]] || return 1
    curl -fsS -m 20 -H 'Content-Type: application/json' -d "$(json content "$TEXT")" \
        -K <(printf 'url = "%s"\n' "$BRIEFINGS_WEBHOOK_URL") >/dev/null 2>&1
}

case "${CHASSIS_ALERT_TRANSPORT:-discord}" in
    matrix | both) routes="alert_post dm_owner webhook" ;;
    *) routes="dm_owner alert_post webhook" ;;
esac
for r in $routes; do
    if "$r"; then
        echo "owner-notice: sent via $r"
        exit 0
    fi
done
echo "owner-notice: nothing got through" >&2
exit 3
