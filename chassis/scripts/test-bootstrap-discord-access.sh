#!/usr/bin/env bash
# Tests for bootstrap-discord-access.sh: the access.json it writes must carry
# the keys the discord@claude-plugins-official plugin reads (dmPolicy,
# allowFrom, groups, pending), or the bot ignores every message.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/bootstrap-discord-access.sh"
tmp="$(mktemp -d)"
# The script reads every DISCORD_*_CHANNEL_ID; an operator shell may have some.
while IFS= read -r v; do unset "$v"; done < <(compgen -e | grep -E '^DISCORD_[A-Z]+_CHANNEL_ID$' || true)
trap 'rm -rf "$tmp"' EXIT

P=111111111111111111
O=222222222222222222
PRIMARY=333333333333333333
OPS=444444444444444444
fail=0

assert() {
    local file="$1" expr="$2" desc="$3"
    if jq -e "$expr" "$file" >/dev/null; then
        echo "ok   $desc"
    else
        echo "FAIL $desc"
        jq . "$file"
        fail=1
    fi
}

run() {
    INSTALLER_DISCORD_USER_ID=$P DISCORD_PRIMARY_CHANNEL_ID=$PRIMARY DISCORD_OPS_CHANNEL_ID=$OPS \
        bash "$SCRIPT" --access-file "$1" >/dev/null
}

# 1. Fresh file.
f="$tmp/fresh.json"
run "$f"
assert "$f" ".dmPolicy == \"allowlist\" and .allowFrom == [\"$P\"] and .pending == {}" "fresh: DM allowlist holds the principal"
assert "$f" ".groups[\"$PRIMARY\"] == {requireMention: false, allowFrom: [\"$P\"]}" "fresh: primary group, no mention needed"
assert "$f" ".groups[\"$OPS\"] == {requireMention: true, allowFrom: [\"$P\"]}" "fresh: ops group needs a mention"
assert "$f" ".policy == \"allowlist\" and .channels[\"$PRIMARY\"].key == \"primary\"" "fresh: chassis record kept"

# 2. A file an older run left in chassis format only.
f="$tmp/chassis-only.json"
jq -n --arg p "$P" --arg c "$PRIMARY" '{policy: "allowlist", channels: {($c): {key: "primary", allow: [$p], requireMention: false}}}' > "$f"
run "$f"
assert "$f" ".dmPolicy == \"allowlist\" and .allowFrom == [\"$P\"]" "chassis-only: plugin DM keys added on re-run"
assert "$f" ".groups[\"$PRIMARY\"].requireMention == false and .groups[\"$OPS\"].requireMention == true" "chassis-only: groups derived for existing and new channels"

# 3. A file the plugin already manages, with other users and settings.
f="$tmp/plugin.json"
jq -n --arg o "$O" --arg c "$PRIMARY" '{dmPolicy: "pairing", allowFrom: [$o], groups: {($c): {requireMention: true, allowFrom: [$o]}}, pending: {abc: {senderId: "1"}}, ackReaction: "eyes"}' > "$f"
run "$f"
assert "$f" ".dmPolicy == \"pairing\" and .ackReaction == \"eyes\" and .pending.abc.senderId == \"1\"" "plugin: dmPolicy, ackReaction and pending kept"
assert "$f" "(.allowFrom | sort) == ([\"$O\", \"$P\"] | sort)" "plugin: principal added to allowFrom, other user kept"
assert "$f" ".groups[\"$PRIMARY\"].requireMention == true and (.groups[\"$PRIMARY\"].allowFrom | index(\"$O\") != null and index(\"$P\") != null)" "plugin: existing group keeps its requireMention and users"

# 4. Idempotent.
cp "$f" "$tmp/before.json"
run "$f"
if cmp -s "$f" "$tmp/before.json"; then echo "ok   re-run changes nothing"; else echo "FAIL re-run changed the file"; fail=1; fi

# 5. No channels: still allowlists the principal's DMs.
f="$tmp/nochan.json"
INSTALLER_DISCORD_USER_ID=$P bash "$SCRIPT" --access-file "$f" >/dev/null 2>&1
assert "$f" ".allowFrom == [\"$P\"] and .groups == {}" "no channels: DM allowlist only"

exit "$fail"
