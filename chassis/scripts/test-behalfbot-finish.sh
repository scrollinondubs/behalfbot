#!/usr/bin/env bash
# test-behalfbot-finish.sh - behalfbot-finish end to end on a throwaway box.
#
# Needs root on a disposable Ubuntu: it creates a user, writes /etc and
# /usr/local/sbin. Run it in a container, never on a real host:
#
#   docker run --rm -v "$PWD":/src:ro ubuntu:24.04 bash /src/chassis/scripts/test-behalfbot-finish.sh
#
# Real: key-intake.py init (installs behalfbot-finish root-owned), runuser,
# tmux, bootstrap-discord-access.sh. Stubbed: the key pull, docker, systemctl
# and the webhook script. Checks the order and user of every step, that
# re-runs skip finished steps, that a failure names its step and a re-run
# continues, that no systemd degrades with a message, that a login restarts
# the session once, and that no key value is ever printed.
set -uo pipefail

if [[ $EUID -ne 0 || ! -f /.dockerenv ]]; then
    echo "SKIP: run this as root inside a throwaway container (see header)"
    exit 0
fi
SRC="$(cd "$(dirname "$0")/../.." && pwd)"

if ! command -v tmux >/dev/null || ! command -v python3 >/dev/null || ! command -v jq >/dev/null || ! command -v openssl >/dev/null; then
    apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 tmux jq openssl >/dev/null
fi

PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

BOT=testbot
H=/home/$BOT
STUB=/opt/finish-stubs
CALLS=/tmp/finish-calls
TOKEN="MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GabcDE.$(printf 'x%.0s' {1..38})"
PRINCIPAL=123456789012345678

id "$BOT" >/dev/null 2>&1 || useradd -m -s /bin/bash "$BOT"
mkdir -p "$STUB"

# ---- stubs --------------------------------------------------------------------

cat >"$STUB/behalfbot-key-intake" <<'EOF'
#!/usr/bin/env bash
echo "key-intake $(id -un) $*" >>/tmp/finish-calls
[[ "$1" == pull ]] || exit 0
if [[ -n "${STUB_KEY_FAIL:-}" ]]; then echo "key-intake: GET /installs/x/sealed answered 401" >&2; exit 2; fi
n=$(( $(cat /tmp/finish-pulls 2>/dev/null || echo 0) + 1 )); echo $n >/tmp/finish-pulls
if [[ -z "${STUB_KEY_NEVER:-}" && $n -ge 2 ]]; then
    runuser -u testbot -- bash -c 'mkdir -p ~/.claude/channels/discord && umask 077 && echo "DISCORD_BOT_TOKEN=$0" > ~/.claude/channels/discord/.env' "$STUB_TOKEN"
    echo "saved discord_bot_token -> ~/.claude/channels/discord/.env (DISCORD_BOT_TOKEN)"
else
    echo "nothing waiting"
fi
EOF

cat >"$STUB/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $(id -un) $(pwd) $*" >>/tmp/finish-calls
case "$*" in
  *"chassis bootstrap"*)
    [[ -n "${STUB_BOOT_FAIL:-}" ]] && { echo "bootstrap: FAIL preflight"; exit 1; }
    if [[ -z "${STUB_BOOT_NO_ACCESS:-}" ]]; then
        mkdir -p ~/.claude/channels/discord
        echo "{\"dmPolicy\":\"allowlist\",\"allowFrom\":[\"$INSTALLER_ID\"],\"groups\":{}}" > ~/.claude/channels/discord/access.json
    fi
    echo "Bootstrap complete" ;;
  *"plugin install"*)
    mkdir -p ~/.claude
    echo '{"enabledPlugins":{"discord@claude-plugins-official":true}}' > ~/.claude/settings.json ;;
  *"--channels"*)
    [[ -e /tmp/finish-blocked ]] && echo "--channels blocked by org policy (plugin:discord@claude-plugins-official)"
    exec sleep 600 ;;
esac
exit 0
EOF

cat >"$STUB/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $(id -un) $*" >>/tmp/finish-calls
EOF
chmod 755 "$STUB"/*
export PATH="$STUB:$PATH" STUB_TOKEN="$TOKEN" INSTALLER_ID="$PRINCIPAL"

# ---- box layout -------------------------------------------------------------------

reset_box() {
    runuser -u "$BOT" -- tmux kill-server 2>/dev/null
    rm -rf "$H/behalfbot" "$H/.behalfbot" "$H/.claude" "$H/.claude.json" "$H/$BOT-discord-up.sh" \
        /etc/behalfbot /usr/local/sbin/behalfbot-* /tmp/finish-units /tmp/finish-pulls /tmp/finish-blocked "$CALLS" /var/log/behalfbot-finish.log
    runuser -u "$BOT" -- bash -c '
        mkdir -p ~/behalfbot/chassis/scripts ~/.behalfbot/state ~/.claude
        echo "{}" > ~/.claude.json
        touch ~/behalfbot/docker-compose.yml'
    cp "$SRC/chassis/scripts/key-intake.py" "$SRC/chassis/scripts/behalfbot-finish.sh" \
        "$SRC/chassis/scripts/bootstrap-discord-access.sh" "$H/behalfbot/chassis/scripts/"
    cat >"$H/behalfbot/chassis/scripts/discord-create-webhooks.py" <<'EOF'
import os, sys
open("/tmp/finish-calls", "a").write(f"webhooks {os.getuid()} {' '.join(sys.argv[1:])}\n")
p = os.path.join(sys.argv[sys.argv.index("--customer-home") + 1], ".env")
with open(p, "a") as f:
    f.write("BRIEFINGS_WEBHOOK_URL=https://discord.com/api/webhooks/1/x\nOPS_WEBHOOK_URL=https://discord.com/api/webhooks/2/y\n")
    f.write("DISCORD_OPS_CHANNEL_ID=223456789012345678\n")
EOF
    cat >"$H/.behalfbot/.env" <<EOF
INSTANCE_NAME=Zoë
INSTALLER_DISCORD_USER_ID=$PRINCIPAL
CHASSIS_PRINCIPAL_USER_ID=$PRINCIPAL
DISCORD_PRIMARY_CHANNEL_ID=323456789012345678
EOF
    echo '{"mcpServers":{"context7":{"command":"npx"},"github":{"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"<GITHUB_PAT>"}}}}' >"$H/.behalfbot/.mcp.json"
    chown -R "$BOT:$BOT" "$H"
    mkdir -p /tmp/finish-units
    : >"$CALLS"; chmod 666 "$CALLS"
    # Real init: makes the box key and installs both root-owned sbin copies.
    python3 "$H/behalfbot/chassis/scripts/key-intake.py" init --worker https://installer.example \
        --install "inst_01KC$(printf '0%.0s' {1..22})" --user "$BOT" >/dev/null
}

finish() { FINISH_UNIT_DIR=/tmp/finish-units FINISH_POLL=1 FINISH_CHECK_WAIT=0 FINISH_KEY_TIMEOUT="${T:-30}" behalfbot-finish </dev/null 2>&1; }
uid=$(id -u "$BOT")

# ---- cases ------------------------------------------------------------------------

echo "1. init installs the finisher"
reset_box
check "behalfbot-finish is root-owned 0755" '[[ "$(stat -c %U:%a /usr/local/sbin/behalfbot-finish)" == root:755 ]]'
check "and is the chassis copy" 'cmp -s /usr/local/sbin/behalfbot-finish "$SRC/chassis/scripts/behalfbot-finish.sh"'

echo "2. full run, keys arrive on the second pull, systemd present"
out="$(FINISH_SYSTEMD=yes finish)"; rc=$?; [[ -n "${DEBUG:-}" ]] && printf "%s\n" "$out"
check "exits 0" '[[ $rc -eq 0 ]]'
check "waited for the key" 'grep -q "Discord bot token received" <<<"$out"'
check "token never printed" '! grep -qF "$TOKEN" <<<"$out" && ! grep -qF "$TOKEN" /var/log/behalfbot-finish.log'
check "webhooks ran as the bot" 'grep -q "^webhooks $uid --customer-home $H/.behalfbot" $CALLS'
check "bootstrap: same invocation as the hand-run, as the bot, from ~/behalfbot" \
    'grep -qF "docker $BOT $H/behalfbot compose -f docker-compose.yml run --rm -e CHASSIS_HOME=/app -e BOT_NAME=$BOT -e INSTANCE_NAME=Zoë chassis bootstrap" $CALLS'
check "webhooks before bootstrap" '[[ $(grep -n "^webhooks" $CALLS | cut -d: -f1) -lt $(grep -n "chassis bootstrap" $CALLS | cut -d: -f1) ]]'
check "plugin installed non-interactively" 'grep -q "claude plugin install discord@claude-plugins-official --scope user" $CALLS'
check "access.json allowlists the customer" 'jq -e --arg u $PRINCIPAL ".allowFrom | index(\$u)" $H/.claude/channels/discord/access.json >/dev/null'
check "onboarding and trust pre-answered" 'jq -e ".hasCompletedOnboarding and .projects[\"/app/customer\"].hasTrustDialogAccepted" $H/.claude.json >/dev/null'
check "fullscreen renderer prompt pre-answered" 'jq -e ".fullscreenUpsellSeenCount >= 99" $H/.claude.json >/dev/null'
check "dispatcher started as the bot, after bootstrap" 'grep -qF "docker $BOT $H/behalfbot compose up -d chassis" $CALLS && [[ $(grep -n "chassis bootstrap" $CALLS | cut -d: -f1) -lt $(grep -n "compose up -d chassis" $CALLS | cut -d: -f1) ]]'
check "no GitHub wiring without a PAT" '! grep -q "^GH_TOKEN=" $H/.behalfbot/.env'
check "bypass pre-answered, keyless MCP off" 'jq -e ".skipDangerousModePermissionPrompt and .disabledMcpjsonServers == [\"github\"] and .enabledMcpjsonServers == [\"context7\"] and .enabledPlugins" $H/.claude/settings.json >/dev/null'
check "claude files owned by the bot" '[[ -z "$(find $H/.claude $H/.claude.json ! -user $BOT)" ]]'
up=$H/$BOT-discord-up.sh
check "up script owned by the bot" '[[ "$(stat -c %U "$up")" == $BOT ]]'
check "up script runs the channel session" 'grep -qF "docker compose run --rm -it -e DISABLE_AUTOUPDATER=1 --name $BOT-discord chassis claude --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions --effort high\"" "$up"'
check "up script checks for the usage-limit menu while running" 'bash -n "$up" && grep -qF "bash \"\$watch\" $BOT-discord --container $BOT-discord" "$up" && grep -qF "watch=\"$H/behalfbot/chassis/scripts/usage-limit-watch.sh\"" "$up"'
check "up script keeps the conversation small while running" 'grep -qF "bash \"\$tidy\" $BOT-discord --container $BOT-discord" "$up" && grep -qF "tidy=\"$H/behalfbot/chassis/scripts/conversation-tidy.sh\"" "$up"'
check "no --model without CLAUDE_MODEL" '! grep -q -- "--model" "$up"'
check "service: oneshot as the bot, KillMode=process" 'grep -q "^User=$BOT" /tmp/finish-units/$BOT-discord.service && grep -q "^KillMode=process" /tmp/finish-units/$BOT-discord.service && grep -q "^ExecStart=$up" /tmp/finish-units/$BOT-discord.service'
check "timer every 5 minutes, enabled" 'grep -q "OnUnitActiveSec=5min" /tmp/finish-units/$BOT-discord.timer && grep -q "systemctl root enable --now $BOT-discord.timer" $CALLS'
check "tmux session running as the bot" 'runuser -u $BOT -- tmux has-session -t $BOT-discord'
check "tells the customer how to log in and detach" 'grep -q "Type /login" <<<"$out" && grep -q "Ctrl-b" <<<"$out"'

echo "3. re-run skips finished steps"
: >"$CALLS"
out="$(FINISH_SYSTEMD=yes finish)"; rc=$?; [[ -n "${DEBUG:-}" ]] && printf "%s\n" "$out"
check "exits 0" '[[ $rc -eq 0 ]]'
check "no pull, webhooks, bootstrap or plugin install" '! grep -qE "^key-intake|^webhooks|chassis bootstrap|plugin install" $CALLS'
check "session left alone" '! grep -q "rm -f $BOT-discord" $CALLS'

echo "4. login detected: one restart, then none"
runuser -u "$BOT" -- bash -c 'echo "{}" > ~/.claude/.credentials.json'
: >"$CALLS"
out="$(FINISH_SYSTEMD=yes finish)"; rc=$?; [[ -n "${DEBUG:-}" ]] && printf "%s\n" "$out"
check "exits 0, says it is running" '[[ $rc -eq 0 ]] && grep -q "Claude is logged in and" <<<"$out"'
check "session restarted" 'grep -q "docker $BOT .* rm -f $BOT-discord" $CALLS && runuser -u $BOT -- tmux has-session -t $BOT-discord'
: >"$CALLS"
FINISH_SYSTEMD=yes finish >/dev/null
check "second run does not restart again" '! grep -q "rm -f $BOT-discord" $CALLS'
printf '#!/bin/bash\necho "check as $(id -un)" >>/tmp/finish-calls\necho "  MISSING  vault: Vaultwarden is not running"\necho "             fix: x"\necho "NOT READY: 1 missing, 9 ok, 0 skipped"\nexit 1\n' >"$H/behalfbot/chassis/scripts/install-check.sh"
out="$(FINISH_SYSTEMD=yes finish)"; rc=$?
check "install check runs as the bot and its gaps are shown" '[[ $rc -eq 0 ]] && grep -q "^check as $BOT" $CALLS && grep -q "install is NOT finished" <<<"$out" && grep -q "  - vault: Vaultwarden is not running" <<<"$out"'
printf '#!/bin/bash\necho "READY: 10 ok, 0 skipped"\n' >"$H/behalfbot/chassis/scripts/install-check.sh"
out="$(FINISH_SYSTEMD=yes finish)"
check "a complete install says so" 'grep -q "everything is in place" <<<"$out"'

echo "5. bootstrap fails, then a re-run continues"
reset_box
out="$(STUB_BOOT_FAIL=1 FINISH_SYSTEMD=yes finish)"; rc=$?
check "exits 1" '[[ $rc -eq 1 ]]'
check "names the step and what to tell Jax" 'grep -q "stopped at step 3 of 6" <<<"$out" && grep -q "sudo behalfbot-finish" <<<"$out"'
check "token still never printed" '! grep -qF "$TOKEN" <<<"$out"'
: >"$CALLS"
out="$(FINISH_SYSTEMD=yes finish)"; rc=$?; [[ -n "${DEBUG:-}" ]] && printf "%s\n" "$out"
check "re-run exits 0" '[[ $rc -eq 0 ]]'
check "re-run skips keys and webhooks, redoes bootstrap" '! grep -qE "^key-intake|^webhooks" $CALLS && grep -q "chassis bootstrap" $CALLS'

echo "6. bootstrap left no access list: the finisher writes it"
reset_box
out="$(STUB_BOOT_NO_ACCESS=1 FINISH_SYSTEMD=yes finish)"; rc=$?
check "exits 0" '[[ $rc -eq 0 ]]'
check "access.json allowlists the customer and the channels" 'jq -e --arg u $PRINCIPAL "(.allowFrom | index(\$u)) and (.channels | has(\"323456789012345678\")) and (.channels | has(\"223456789012345678\"))" $H/.claude/channels/discord/access.json >/dev/null'
check "written by the bot" '[[ "$(stat -c %U $H/.claude/channels/discord/access.json)" == $BOT ]]'

echo "7. no systemd"
reset_box
out="$(FINISH_SYSTEMD=no finish)"; rc=$?
check "exits 0 with a clear note" '[[ $rc -eq 0 ]] && grep -q "no systemd" <<<"$out"'
check "no units, no systemctl" '[[ ! -e /tmp/finish-units/$BOT-discord.service ]] && ! grep -q "^systemctl.*$BOT-discord" $CALLS'
check "session still started" 'runuser -u $BOT -- tmux has-session -t $BOT-discord'

echo "8. keys never arrive"
reset_box
out="$(STUB_KEY_NEVER=1 T=3 FINISH_SYSTEMD=yes finish)"; rc=$?
check "exits 1 at step 1" '[[ $rc -eq 1 ]] && grep -q "stopped at step 1 of 6" <<<"$out" && grep -q "No Discord bot token arrived" <<<"$out"'
check "went no further" '! grep -qE "^webhooks|chassis bootstrap" $CALLS'
out="$(STUB_KEY_FAIL=1 T=2 FINISH_SYSTEMD=yes finish)"
check "a Worker refusal is shown" 'grep -q "answered 401" <<<"$out"'

echo "9. CLAUDE_MODEL and bad input"
reset_box
echo "CLAUDE_MODEL=claude-opus-5-5" >>"$H/.behalfbot/.env"
FINISH_SYSTEMD=no finish >/dev/null
check "--model added from CLAUDE_MODEL" 'grep -qF -- "--effort high --model claude-opus-5-5\"" $H/$BOT-discord-up.sh'
sed -i "s/^INSTALLER_DISCORD_USER_ID=.*/INSTALLER_DISCORD_USER_ID=sean/" "$H/.behalfbot/.env"
out="$(FINISH_SYSTEMD=no finish)"; rc=$?
check "bad Discord id stops before anything runs" '[[ $rc -eq 1 ]] && grep -q "INSTALLER_DISCORD_USER_ID" <<<"$out"'
rm -rf /etc/behalfbot
out="$(finish)"; rc=$?
check "no key intake: says so" '[[ $rc -eq 1 ]] && grep -q "no key intake set up" <<<"$out"'

echo "10. company seat blocks channels: plain message, and a re-run checks again"
reset_box
runuser -u "$BOT" -- bash -c 'echo "{}" > ~/.claude/.credentials.json'
touch /tmp/finish-blocked
out="$(FINISH_SYSTEMD=no finish)"; rc=$?; [[ -n "${DEBUG:-}" ]] && printf "%s\n" "$out"
check "exits 1 and names the fix" '[[ $rc -eq 1 ]] && grep -q "does not allow Discord yet" <<<"$out" && grep -q "Channels" <<<"$out"'
check "does not say it is running" '! grep -q "Claude is logged in and" <<<"$out"'
rm -f /tmp/finish-blocked
: >"$CALLS"
out="$(FINISH_SYSTEMD=no finish)"; rc=$?
check "re-run after the Owner fixes it: restarts and finishes" '[[ $rc -eq 0 ]] && grep -q "Claude is logged in and" <<<"$out" && grep -q "rm -f $BOT-discord" $CALLS'

echo "11. GitHub PAT present"
reset_box
PAT="ghp_$(printf 'y%.0s' {1..36})"
echo "GITHUB_PAT=$PAT" >>"$H/.behalfbot/.env"
out="$(FINISH_SYSTEMD=no finish)"; rc=$?; [[ -n "${DEBUG:-}" ]] && printf "%s\n" "$out"
check "exits 0" '[[ $rc -eq 0 ]]'
check "github MCP reads the variable, not a literal" 'jq -e ".mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN == \"\${GITHUB_PAT}\"" $H/.behalfbot/.mcp.json >/dev/null'
check "github MCP enabled" 'jq -e "(.enabledMcpjsonServers | index(\"github\")) and ((.disabledMcpjsonServers // []) | index(\"github\") | not)" $H/.claude/settings.json >/dev/null'
check "GH_TOKEN and GIT_CONFIG_GLOBAL in .env, once" '[[ $(grep -c "^GH_TOKEN=\\\${GITHUB_PAT}$" $H/.behalfbot/.env) -eq 1 && $(grep -c "^GIT_CONFIG_GLOBAL=/app/customer/state/gitconfig$" $H/.behalfbot/.env) -eq 1 ]]'
check "PAT never printed" '! grep -qF "$PAT" <<<"$out" && ! grep -qF "$PAT" /var/log/behalfbot-finish.log'
FINISH_SYSTEMD=no finish >/dev/null
check "re-run adds nothing twice" '[[ $(grep -c "^GH_TOKEN=" $H/.behalfbot/.env) -eq 1 ]]'

runuser -u "$BOT" -- tmux kill-server 2>/dev/null
echo ""
echo "passed $PASS, failed $FAIL"
[[ $FAIL -eq 0 ]]
