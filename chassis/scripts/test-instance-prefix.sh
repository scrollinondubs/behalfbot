#!/usr/bin/env bash
# Tests for _instance-prefix.sh and the bot-identity pre-flight with a
# display name that is not plain ASCII.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=chassis/scripts/_instance-prefix.sh
source "$HERE/_instance-prefix.sh"

fail=0
check() {
    local got
    got="$(instance_prefix "$1")"
    if [[ "$got" == "$2" ]]; then
        printf 'ok   %-12s -> %s\n' "$1" "$got"
    else
        printf 'FAIL %-12s -> %s (want %s)\n' "$1" "$got" "$2"
        fail=1
    fi
}

check "Ozzy" "OZZY_"
check "asimov" "ASIMOV_"
check "Zoë" "ZOE_"
check "Ana Bot" "ANA_BOT_"
check "Ñandú-2" "NANDU_2_"
check "9lives" "_9LIVES_"
check "李" ""

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/chassis.config.yaml" <<'YAML'
identity:
  assistant:
    name: Zoë
YAML
cat > "$tmp/.env" <<'ENV'
INSTANCE_NAME=Zoë
BRIEFINGS_WEBHOOK_URL=https://discord.com/api/webhooks/1/x
ZOE_OPS_WEBHOOK_URL=https://discord.com/api/webhooks/2/y
ENV
if out="$(CUSTOMER_HOME="$tmp" CHASSIS_HOME="$tmp" bash "$HERE/preflight-bot-identity.sh" 2>&1)"; then
    echo "ok   preflight passes with INSTANCE_NAME=Zoë"
    grep -q 'ZOE_OPS_WEBHOOK_URL configured' <<<"$out" || { echo "FAIL prefixed var not found"; fail=1; }
else
    echo "FAIL preflight with INSTANCE_NAME=Zoë:"
    printf '%s\n' "$out"
    fail=1
fi

exit "$fail"
