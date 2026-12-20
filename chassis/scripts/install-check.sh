#!/usr/bin/env bash
# install-check.sh - is this managed install complete?
#
# Compares a container install with what every install is supposed to have, and
# says READY only when nothing is missing. An install is not done until it does
# (behalfbot#371): bootstrap used to print "complete" after steps that failed
# or were never built, so installs were handed over without a vault, and some
# without safety rules.
#
# Run on the server as the bot user. It changes nothing, and prints names and
# never a value, so the owner can paste the result into chat:
#   bash ~/behalfbot/chassis/scripts/install-check.sh
#
# An owner may turn something down. Write it in
# ~/.behalfbot/state/install-check/waived, one per line: <name> <date and reason>
# It then shows as "skipped" and does not block. "rules", "guardrails" and
# "keys-private" cannot be skipped.
#
# Exit: 0 READY, 1 something is missing, 2 cannot run here.
# The last result is kept in ~/.behalfbot/state/install-check/latest.txt.
# Tests: chassis/scripts/test-install-check.sh

set -uo pipefail

if [[ "$(id -u)" -eq 0 && "${ALLOW_ROOT_FOR_TEST:-}" != 1 ]]; then
    echo "Run this as the bot's user, not root." >&2
    exit 2
fi
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CU="${CUSTOMER_HOME:-$HOME/.behalfbot}"
ETC="${INSTALL_CHECK_ETC:-/etc}"
REBOOT_FILE="${INSTALL_CHECK_REBOOT_FILE:-/var/run/reboot-required}"
[[ -d "$CU" ]] || { echo "No $CU here. Is this the bot's user?" >&2; exit 2; }
command -v docker >/dev/null || { echo "docker is not on this machine. This check is for container installs." >&2; exit 2; }

UP=""
for f in "$HOME"/*-discord-up.sh; do [[ -f "$f" ]] && UP="$f" && break; done
SESSION="$(basename "${UP:-none-discord-up.sh}" -up.sh)"
OUT="$CU/state/install-check"
WAIVED="$OUT/waived"
mkdir -p "$OUT"

MISSING=0 OK=0 SKIPPED=0 REPORT=""
line() { REPORT+="$1"$'\n'; }
ok() { OK=$((OK + 1)); line "  ok       $1: $2"; }
# missing <name> <what is wrong> <how to fix it>
missing() {
    local why=""
    if [[ "$1" != rules && "$1" != guardrails && "$1" != keys-private && -r "$WAIVED" ]]; then
        why="$(awk -v n="$1" '$1 == n && NF > 1 { $1 = ""; sub(/^ /, ""); print; exit }' "$WAIVED")"
    fi
    if [[ -n "$why" ]]; then
        SKIPPED=$((SKIPPED + 1))
        line "  skipped  $1: $why"
    else
        MISSING=$((MISSING + 1))
        line "  MISSING  $1: $2"
        line "             fix: $3"
    fi
}

# Is KEY in the customer .env a Discord id? Reads it without sourcing the file.
discord_id() { grep -qE "^(export )?$1=[\"']?[0-9]{17,20}([\"', ]|\$)" "$CU/.env" 2>/dev/null; }
running() { [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" == true ]]; }

# --- the bot's rules and safety layer ------------------------------------------
if gaps="$(python3 "$DIR/hydrate-claude-md.py" --customer-home "$CU" --check 2>&1)"; then
    ok rules "CLAUDE.md has the safety sections"
else
    missing rules "$(tail -1 <<<"$gaps")" "python3 $DIR/hydrate-claude-md.py --customer-home $CU --add-missing"
fi

hooks="$(cat "$CU/.claude/settings.json" 2>/dev/null)"
WIRE="python3 $DIR/bootstrap-claude-project.py --customer-home $CU --skip-plugin-install"
if [[ "$hooks" == *guardrails.sh* && -f "$CU/.claude/hooks/chassis-hook.sh" ]]; then
    ok guardrails "the hook is wired"
else
    missing guardrails "the guardrails hook is not in .claude/settings.json" "add it, see docs/security.md 'Registering the hooks'"
fi
if [[ "$hooks" == *principal-policy-hook.sh* ]] && discord_id CHASSIS_PRINCIPAL_USER_ID; then
    ok owner-only "the bot is reminded that only its owner gives orders"
else
    missing owner-only "the principal-policy hook or CHASSIS_PRINCIPAL_USER_ID is missing" "$WIRE, and set CHASSIS_PRINCIPAL_USER_ID in .env to the owner's Discord id"
fi
if { discord_id CHASSIS_PRINCIPAL_USER_ID || discord_id INSTALLER_DISCORD_USER_ID; } &&
    { discord_id CHASSIS_CONTROL_CHANNEL_IDS || discord_id DISCORD_PRIMARY_CHANNEL_ID; }; then
    ok kill-switch "the owner and the control channel are set"
else
    missing kill-switch "no owner id or no control channel, so 'halt' does nothing" "set CHASSIS_PRINCIPAL_USER_ID and CHASSIS_CONTROL_CHANNEL_IDS in .env"
fi

# --- keys ------------------------------------------------------------------------
open_files="$(find "$CU/.env" "$CU/.env.baked" "$HOME/behalfbot/.env" "$HOME/.claude/.credentials.json" \
    "$HOME/.claude/channels/discord/.env" \( -perm -040 -o -perm -020 -o -perm -004 -o -perm -002 \) 2>/dev/null | tr '\n' ' ')"
if [[ -z "$open_files" ]]; then
    ok keys-private "only the bot's user can read the key files"
else
    missing keys-private "other users can read $open_files" "chmod 600 $open_files"
fi
VAULT_FIX="the owner runs: bash $DIR/vault-setup.sh"
if ! running behalfbot-vaultwarden; then
    missing vault "Vaultwarden is not running" "$VAULT_FIX"
elif ! docker exec "$SESSION" python3 /app/customer/scripts/vault.py check >/dev/null 2>&1; then
    missing vault "Vaultwarden is running, but the bot cannot open it" "$VAULT_FIX"
elif ! grep -q 'vault.py sync' "${UP:-/dev/null}"; then
    missing vault "the bot can open Vaultwarden, but its keys are not kept in step with it" "$VAULT_FIX"
else
    ok vault "running, and the bot's keys are kept in step with it"
fi

# --- second brain ----------------------------------------------------------------
# Asked from where the bot runs, with the .env the bot loads: a docker exec
# shell does not have those keys by itself. Prints a status, never a value.
brain="$(docker exec -i "$SESSION" python3 - 2>/dev/null <<'PY'
import os, re, runpy
for line in open("/app/customer/.env"):
    m = re.match(r"^(?:export )?([A-Z][A-Z0-9_]*)=(.*)$", line.strip())
    if m:
        os.environ.setdefault(m.group(1), m.group(2).strip("\"'"))
root = "/app/chassis"
for r in (os.environ.get("CHASSIS_ROOT"), "/app/customer/chassis/chassis"):
    if r and os.path.isdir(r + "/scripts"):
        root = r
        break
runpy.run_path(root + "/scripts/check-second-brain-backend.py", run_name="__main__")
PY
)"
brain="$(tail -1 <<<"$brain")"
map_id="$(awk '/^second_brain:/ { on = 1; next } on && /^[^ #]/ { exit } on && /^  map:/ { m = 1; next }
    on && m && /doc_id:/ { print $2; exit }' "$CU/chassis.config.yaml" 2>/dev/null | tr -d "\"'")"
grep -qE '^(export )?SECOND_BRAIN_MAP_DOC=["'"'"']?[A-Za-z0-9]' "$CU/.env" 2>/dev/null && map_id="set in .env"
if [[ "$brain" != PASS* ]]; then
    missing second-brain "not connected" "docs/second-brain-adapters.md"
elif [[ -z "$map_id" || "$map_id" == null || "$map_id" == "<"* || "$map_id" == "#"* ]]; then
    missing second-brain "connected, but it has no map, so the bot does not know what is in it" "chassis/docs/second-brain-map.md"
elif [[ "$hooks" != *load-second-brain-map.sh* ]]; then
    missing second-brain "connected, but its map is not loaded at session start" "$WIRE"
else
    ok second-brain "connected, and its map loads at session start"
fi

# --- staying up --------------------------------------------------------------------
if [[ -z "$UP" ]]; then
    missing keep-alive "no ~/<bot>-discord-up.sh" "run sudo behalfbot-finish"
elif ! systemctl is-enabled "$SESSION.timer" >/dev/null 2>&1; then
    missing keep-alive "$SESSION.timer is not enabled, so the bot stays down after a reboot" "run sudo behalfbot-finish"
elif ! running "$SESSION"; then
    missing keep-alive "the bot's session is not running" "bash $UP"
else
    ok keep-alive "the session is up and comes back after a reboot"
fi
if running behalfbot; then
    ok scheduled-jobs "the dispatcher is running"
else
    missing scheduled-jobs "the dispatcher is not running, so nothing scheduled happens" "cd ~/behalfbot && docker compose up -d chassis"
fi
if [[ ! -r "$CU/HEARTBEATS.md" ]]; then
    missing job-paths "no HEARTBEATS.md" "re-run bootstrap"
elif [[ -n "$(awk '/^## / { job = ($2 ~ /^[a-z0-9_-]+$/); yaml = 0 } /^```/ { yaml = job && /^```yaml/; next }
    yaml && /^gather:.*[$][{]?CHASSIS_HOME[}]?\/chassis\/scripts/' "$CU/HEARTBEATS.md")" ]]; then
    # Only real jobs, read the way the dispatcher does: the file also has examples.
    missing job-paths "jobs in HEARTBEATS.md use \${CHASSIS_HOME}/chassis/scripts, which the container does not have" "replace it with \${CHASSIS_ROOT}/scripts"
else
    ok job-paths "scheduled jobs point at files the container has"
fi
if [[ "$(grep 'conversation limit' "$CU/logs/conversation-tidy.log" 2>/dev/null | tail -1)" == *"NOT in effect"* ]]; then
    missing small-conversation "the size limit is set, but another setting overrides it" "look for CLAUDE_CODE_AUTO_COMPACT_WINDOW or --autocompact where the bot is started"
elif grep -q conversation-tidy.sh "${UP:-/dev/null}"; then
    ok small-conversation "the size limit and nightly clear are on"
else
    missing small-conversation "the conversation grows without a limit, so messages get expensive" "bash $DIR/enable-conversation-tidy.sh"
fi
if grep -q usage-limit-watch.sh "${UP:-/dev/null}"; then
    ok usage-limit "the bot recovers from Claude's usage-limit menu"
else
    missing usage-limit "at the usage limit the bot goes quiet until someone presses Escape" "bash $DIR/enable-usage-limit-watch.sh"
fi
if grep -qiE '^(## |\| *)[a-z0-9_-]*backup' "$CU/HEARTBEATS.md" 2>/dev/null; then
    ok backup "a backup job is scheduled"
else
    missing backup "no backup job in HEARTBEATS.md" "add one, with a copy off this server"
fi

# --- the server ----------------------------------------------------------------------
auth="$(ssh -o PreferredAuthentications=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout=5 nobody@localhost 2>&1 | tail -1)"
if [[ "$auth" == *password* || "$auth" == *keyboard-interactive* ]]; then
    missing ssh-keys-only "SSH accepts passwords, and bots start guessing within minutes" "as root, once the owner's key login works: PasswordAuthentication no and KbdInteractiveAuthentication no, then reload ssh"
else
    ok ssh-keys-only "SSH takes no passwords"
fi
if grep -q '^ENABLED=yes' "$ETC/ufw/ufw.conf" 2>/dev/null; then
    ok firewall "on"
else
    missing firewall "off" "as root: ufw allow OpenSSH && ufw --force enable"
fi
if [[ ! -e "$REBOOT_FILE" ]]; then
    ok updates "no reboot is waiting"
else
    missing updates "security updates are waiting for a reboot" "move the bot's own files into its mounted folders first (a reboot deletes the rest), then reboot"
fi

if ((MISSING == 0)); then
    verdict="READY: $OK ok, $SKIPPED skipped"
else
    verdict="NOT READY: $MISSING missing, $OK ok, $SKIPPED skipped"
fi
printf 'Install check for %s\n%s%s\n' "${SESSION%-discord}" "$REPORT" "$verdict" | tee "$OUT/latest.txt"
((MISSING == 0))
