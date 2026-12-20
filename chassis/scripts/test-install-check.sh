#!/usr/bin/env bash
# Tests install-check.sh: a complete install is READY, and breaking any one
# thing makes exactly that line MISSING. docker, systemctl and ssh are stubs;
# the CLAUDE.md check and the hook wiring are the real scripts.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(mktemp -d)"   # left for the system to clean up
mkdir -p "$ROOT/bin"
export PATH="$ROOT/bin:$PATH" ALLOW_ROOT_FOR_TEST=1
unset CUSTOMER_HOME CHASSIS_HOME CHASSIS_ROOT
CASE=0 PASS=0 FAIL=0
check() { if eval "$2"; then PASS=$((PASS + 1)); echo "  ok   $1"; else FAIL=$((FAIL + 1)); echo "  FAIL $1"; fi; }
SECRET="sk-do-not-print-me"

# $BOX/down lists containers that are not running; novault, nobrain, notimer
# and sshpw switch the other answers.
cat >"$ROOT/bin/docker" <<'E'
#!/usr/bin/env bash
if [[ "$1" == inspect ]]; then
    name="${@: -1}"
    grep -qx "$name" "$BOX/down" 2>/dev/null && { echo false; exit 0; }
    echo true
elif [[ "$*" == *"vault.py check"* ]]; then [[ ! -e "$BOX/novault" ]]
elif [[ "$*" == *python3* ]]; then
    cat >/dev/null
    if [[ -e "$BOX/nobrain" ]]; then echo "SKIP|NOTION_API_TOKEN not set"; else echo "PASS|Notion API reached"; fi
fi
E
cat >"$ROOT/bin/systemctl" <<'E'
#!/usr/bin/env bash
[[ ! -e "$BOX/notimer" ]]
E
cat >"$ROOT/bin/ssh" <<'E'
#!/usr/bin/env bash
if [[ -e "$BOX/sshpw" ]]; then echo "nobody@localhost: Permission denied (publickey,password)." >&2
else echo "nobody@localhost: Permission denied (publickey)." >&2; fi
exit 255
E
chmod +x "$ROOT/bin/"*

# A complete install.
box() {
    CASE=$((CASE + 1)); export BOX="$ROOT/$CASE"; export HOME="$BOX/home"
    CU="$HOME/.behalfbot"; export INSTALL_CHECK_ETC="$BOX/etc" INSTALL_CHECK_REBOOT_FILE="$BOX/reboot"
    mkdir -p "$CU" "$BOX/etc/ufw"
    echo "ENABLED=yes" >"$BOX/etc/ufw/ufw.conf"
    (umask 077; printf 'CHASSIS_PRINCIPAL_USER_ID=123456789012345678\nCHASSIS_CONTROL_CHANNEL_IDS=223456789012345678\nOPENAI_API_KEY=%s\n' "$SECRET" >"$CU/.env")
    printf 'identity:\n  principal:\n    full_name: Ana\n  assistant:\n    name: Zoe\nsecond_brain:\n  backend: notion\n  map:\n    doc_id: "abc123"   # the map\n' >"$CU/chassis.config.yaml"
    # The example block is copied from HEARTBEATS.md.template. It is not a job.
    printf '## Format example (no real heartbeat)\n\n```yaml\ngather: ${CHASSIS_HOME}/chassis/scripts/gather-template.sh\n```\n\n## local-backup (nightly)\n\n```yaml\ngather: ${CHASSIS_ROOT}/scripts/pg-backup.sh\n```\n' >"$CU/HEARTBEATS.md"
    printf 'bash conversation-tidy.sh\nbash usage-limit-watch.sh\nvault.py sync\n' >"$HOME/zoe-discord-up.sh"
    python3 "$SRC/hydrate-claude-md.py" --customer-home "$CU" >/dev/null
    python3 "$SRC/bootstrap-claude-project.py" --customer-home "$CU" --memory-dir "$BOX/mem" --skip-plugin-install >/dev/null
}
run() { out="$(bash "$SRC/install-check.sh" 2>&1)"; rc=$?; }
# only <name>: that line and nothing else is missing
only() { [[ $rc -eq 1 && "$(grep -c '^  MISSING' <<<"$out")" -eq 1 ]] && grep -q "^  MISSING  $1:" <<<"$out" && grep -q "^NOT READY: 1 missing" <<<"$out"; }

echo "1. a complete install"
box; run; [[ $rc -eq 0 ]] || echo "$out"
check "READY, exits 0" '[[ $rc -eq 0 && "$(tail -1 <<<"$out")" == READY:* ]]'
check "result kept for later" 'cmp -s <(echo "$out") "$CU/state/install-check/latest.txt"'
check "no value from .env is printed" '! grep -qE "$SECRET|123456789012345678" <<<"$out"'

echo "2. each gap is named, alone"
gap() { run; check "$1" "only $1"; }
box; printf '# Mine\n\n## Second Brain\nNotion.\n' >"$CU/CLAUDE.md"; gap rules
check "and says which sections" 'grep -q "lacks: Email Routing, Hard Limits, Safety" <<<"$out"'
box; python3 - "$CU/.claude/settings.json" <<'E'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); del d["hooks"]["PreToolUse"]; json.dump(d, open(p, "w"))
E
gap guardrails
box; sed -i.x 's/^CHASSIS_PRINCIPAL_USER_ID/INSTALLER_DISCORD_USER_ID/' "$CU/.env"; gap owner-only
box; sed -i.x '/^CHASSIS_CONTROL/d' "$CU/.env"; gap kill-switch
box; chmod 644 "$CU/.env"; gap keys-private
box; echo behalfbot-vaultwarden >"$BOX/down"; gap vault
box; touch "$BOX/novault"; gap vault
box; sed -i.x '/vault.py/d' "$HOME/zoe-discord-up.sh"; gap vault
box; touch "$BOX/nobrain"; gap second-brain
box; sed -i.x 's/"abc123"/""/' "$CU/chassis.config.yaml"; gap second-brain
box; touch "$BOX/notimer"; gap keep-alive
box; echo zoe-discord >"$BOX/down"; gap keep-alive
box; echo behalfbot >"$BOX/down"; gap scheduled-jobs
box; sed -i.x 's/CHASSIS_ROOT}/CHASSIS_HOME}\/chassis/' "$CU/HEARTBEATS.md"; gap job-paths
box; printf 'bash usage-limit-watch.sh\nvault.py sync\n' >"$HOME/zoe-discord-up.sh"; gap small-conversation
box; printf 'bash conversation-tidy.sh\nvault.py sync\n' >"$HOME/zoe-discord-up.sh"; gap usage-limit
box; mkdir -p "$CU/logs"; echo "2026-12-20 zoe: conversation limit saved but NOT in effect: x" >"$CU/logs/conversation-tidy.log"; gap small-conversation
box; printf '## morning-briefing\n' >"$CU/HEARTBEATS.md"; gap backup
box; touch "$BOX/sshpw"; gap ssh-keys-only
box; echo "ENABLED=no" >"$BOX/etc/ufw/ufw.conf"; gap firewall
box; touch "$BOX/reboot"; gap updates

echo "3. what an owner may turn down"
box; printf 'bash conversation-tidy.sh\nvault.py sync\n' >"$HOME/zoe-discord-up.sh"; mkdir -p "$CU/state/install-check"
echo "usage-limit 2026-12-19 watches it themselves" >"$CU/state/install-check/waived"; run
check "shown as skipped, READY" '[[ $rc -eq 0 ]] && grep -q "skipped  usage-limit: 2026-12-19 watches" <<<"$out"'
echo "usage-limit" >"$CU/state/install-check/waived"; run
check "a reason is required" 'only usage-limit'
box; mkdir -p "$CU/state/install-check"; echo "rules 2026-12-19 no thanks" >"$CU/state/install-check/waived"; : >"$CU/CLAUDE.md"; run
check "safety rules cannot be skipped" 'only rules'

echo "4. the suggested fixes work"
box; printf '# Mine\n\n## Second Brain\nNotion.\n' >"$CU/CLAUDE.md"; cp "$CU/CLAUDE.md" "$BOX/before"
echo '{"hooks":{"PreToolUse":[{"matcher":"","hooks":[{"type":"command","command":"guardrails.sh"}]}]}}' >"$CU/.claude/settings.json"
python3 "$SRC/hydrate-claude-md.py" --customer-home "$CU" --add-missing >/dev/null
python3 "$SRC/bootstrap-claude-project.py" --customer-home "$CU" --memory-dir "$BOX/mem" --skip-plugin-install >/dev/null
run
check "READY after both" '[[ $rc -eq 0 ]]'
check "the owner's own text is untouched, at the top" '[[ "$(head -n "$(wc -l <"$BOX/before")" "$CU/CLAUDE.md")" == "$(cat "$BOX/before")" ]]'

echo "5. wrong place"
HOME="$ROOT/nobody" bash "$SRC/install-check.sh" >/dev/null 2>&1; rc=$?
check "no install here: exits 2" '[[ $rc -eq 2 ]]'

echo; echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
