#!/usr/bin/env bash
# behalfbot-finish - the one command a customer types after lockout
# (docs/managed-install-runbook.md section 7.9).
#
#   sudo behalfbot-finish
#
# Installed root-owned at /usr/local/sbin/behalfbot-finish by
# `key-intake.py init`. Everything it needs comes from the box: the bot user
# from the key-intake config, the names from the customer .env the operator
# filled in before lockout. In order:
#
#   1. pulls the sealed keys now, and waits until the Discord bot token is on
#      the box
#   2. as the bot: creates the #briefings and #ops webhooks, then runs
#      bootstrap in the chassis image
#   3. checks the Discord access list lets the customer in
#   4. as the bot: installs the Discord plugin and pre-answers Claude's
#      first-run screens (theme, folder trust, bypass mode), so only the login
#      is left
#   5. writes the keep-alive (tmux session, systemd service + 5-minute timer)
#      and starts it
#   6. attaches the customer to the session for the login, then restarts the
#      session once they are logged in, so Discord switches on
#
# Safe to re-run after any failure: finished steps are checked and skipped.
# Prints no key values. Root never runs a file the bot user can change: every
# write into the bot's home and every bot-side script runs as the bot.
#
# Test overrides (never set on a real box): KEY_INTAKE_ETC, FINISH_UNIT_DIR,
# FINISH_SYSTEMD=yes|no, FINISH_KEY_TIMEOUT, FINISH_POLL, FINISH_LOG,
# FINISH_NO_ATTACH=1. OPERATOR_NAME in the customer .env names who to tell
# on a failure (default Jax).
set -uo pipefail

ETC="${KEY_INTAKE_ETC:-/etc/behalfbot/key-intake}"
UNIT_DIR="${FINISH_UNIT_DIR:-/etc/systemd/system}"
KEY_TIMEOUT="${FINISH_KEY_TIMEOUT:-1200}"
POLL="${FINISH_POLL:-20}"
LOG="${FINISH_LOG:-/var/log/behalfbot-finish.log}"
PLUGIN="discord@claude-plugins-official"
MARKETPLACE="anthropics/claude-plugins-official"
STEP="starting"
OP="Jax"

say() { printf '%s\n' "$*"; }
step() { STEP="$1"; say ""; say "== Step $1"; }

fail() {
    say ""
    say "Something went wrong at step $STEP."
    [[ -n "${1:-}" ]] && say "  $1"
    say ""
    say "Please tell $OP in Discord: \"behalfbot-finish stopped at step $STEP\""
    say "and send a photo of this screen. Then you can run it again any time:"
    say "  sudo behalfbot-finish"
    exit 1
}

# Runs a step's command with its output in the log, not on screen. On failure
# shows the last lines: the chassis scripts print key names, never values.
quiet() {
    local rc
    "$@" >>"$LOG" 2>&1
    rc=$?
    if [[ $rc -ne 0 ]]; then
        say "  (last lines of $LOG)"
        tail -n 8 "$LOG" | sed 's/^/    /'
    fi
    return $rc
}

if [[ $EUID -ne 0 && -z "${KEY_INTAKE_ETC:-}" ]]; then
    say "This needs to run as root. Type:  sudo behalfbot-finish"
    exit 1
fi
( umask 077; : >>"$LOG" ) 2>/dev/null || LOG=/dev/null

# ---- who and where ----------------------------------------------------------

[[ -r "$ETC/config.json" ]] || { STEP="0 (setup)"; fail "This box has no key intake set up yet ($ETC/config.json is missing)."; }
BOT="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["user"])' "$ETC/config.json" 2>/dev/null)"
[[ "$BOT" =~ ^[a-z][a-z0-9]{1,20}$ ]] || { STEP="0 (setup)"; fail "The key intake config names no valid bot user."; }
H="$(getent passwd "$BOT" | cut -d: -f6)"
[[ -n "$H" && -d "$H" ]] || { STEP="0 (setup)"; fail "The bot user $BOT has no home folder."; }
CH="$H/behalfbot"
CU="$H/.behalfbot"
SESSION="$BOT-discord"
UP="$H/$BOT-discord-up.sh"
TOKEN_ENV="$H/.claude/channels/discord/.env"
ACCESS="$H/.claude/channels/discord/access.json"

# KEY=value from a dotenv file, without sourcing it.
env_get() {
    [[ -r "$2" ]] || return 0
    grep -E "^(export )?$1=" "$2" | tail -n 1 | sed -E "s/^(export )?$1=//; s/^([\"'])(.*)\1\$/\2/"
}
has_key() { [[ -n "$(env_get "$1" "$2")" ]]; }

# As the bot, from the chassis clone, with the bot's HOME. TMUX is dropped so
# the bot's tmux never reaches for a root tmux server this was started from.
as_bot() { (cd "$CH" && runuser -u "$BOT" -- env -u TMUX HOME="$H" "$@"); }

[[ -d "$CH/.git" || -f "$CH/docker-compose.yml" ]] || { STEP="0 (setup)"; fail "The chassis folder $CH is missing."; }
NAME="$(env_get INSTANCE_NAME "$CU/.env")"
PRINCIPAL="$(env_get INSTALLER_DISCORD_USER_ID "$CU/.env")"
MODEL="$(env_get CLAUDE_MODEL "$CU/.env")"
op="$(env_get OPERATOR_NAME "$CU/.env")"
[[ "$op" =~ ^[[:alnum:]\ ._-]{1,40}$ ]] && OP="$op"
[[ -n "$NAME" ]] || { STEP="0 (setup)"; fail "INSTANCE_NAME is not set in $CU/.env."; }
[[ "$PRINCIPAL" =~ ^[0-9]{17,20}$ ]] || { STEP="0 (setup)"; fail "INSTALLER_DISCORD_USER_ID in $CU/.env is missing or not a Discord user id."; }
[[ -z "$MODEL" || "$MODEL" =~ ^[a-z0-9][a-z0-9.-]{1,60}$ ]] || { STEP="0 (setup)"; fail "CLAUDE_MODEL in $CU/.env does not look like a model name."; }

say "Setting up $NAME (Linux user $BOT). This takes 5 to 15 minutes."
say "Progress notes go to $LOG."

# ---- 1. keys ----------------------------------------------------------------

step "1 of 6: your keys"
if has_key DISCORD_BOT_TOKEN "$TOKEN_ENV"; then
    say "  Discord bot token is already on this box."
else
    command -v behalfbot-key-intake >/dev/null || fail "behalfbot-key-intake is not installed."
    say "  Waiting for the keys you paste into the key link $OP sent you."
    say "  If you have not done that yet, do it now; this screen will notice."
    waited=0
    while :; do
        out="$(behalfbot-key-intake pull 2>&1)"
        rc=$?
        printf '%s\n' "$out" | grep -E '^saved ' | sed 's/^/  /'
        has_key DISCORD_BOT_TOKEN "$TOKEN_ENV" && break
        if [[ $rc -eq 2 ]]; then
            say "  (key check said: $(printf '%s' "$out" | tail -n 1 | cut -c1-120))"
        fi
        if (( waited >= KEY_TIMEOUT )); then
            fail "No Discord bot token arrived within $((KEY_TIMEOUT / 60)) minutes."
        fi
        (( waited > 0 && waited % 60 == 0 )) && say "  still waiting ($((waited / 60)) min so far)..."
        sleep "$POLL"
        waited=$((waited + POLL))
    done
    say "  Discord bot token received."
fi
# The key form once left ~/.claude root-owned; the bot must own its own files.
chown -R "$BOT:$BOT" "$H/.claude" 2>/dev/null || true

# ---- 2. Discord channels and bootstrap ---------------------------------------

step "2 of 6: Discord channels"
if has_key BRIEFINGS_WEBHOOK_URL "$CU/.env" && has_key OPS_WEBHOOK_URL "$CU/.env"; then
    say "  #briefings and #ops are already set up."
else
    quiet as_bot python3 "$CH/chassis/scripts/discord-create-webhooks.py" --customer-home "$CU" \
        || fail "Could not create the #briefings and #ops channels. Is the bot in your Discord server?"
    say "  Created #briefings and #ops."
fi

step "3 of 6: setting up the assistant"
DONE_MARK="$CU/state/finish-bootstrap.done"
if [[ -f "$DONE_MARK" ]]; then
    say "  Already done."
else
    say "  This is the slow part (a few minutes)."
    quiet as_bot docker compose -f docker-compose.yml run --rm \
        -e CHASSIS_HOME=/app -e BOT_NAME="$BOT" -e INSTANCE_NAME="$NAME" chassis bootstrap \
        || fail "The setup script (bootstrap) failed."
    as_bot mkdir -p "$CU/state" && as_bot touch "$DONE_MARK"
    say "  Done."
fi
# The dispatcher runs heartbeats and scheduled tasks. Bootstrap does not start
# it (behalfbot#365); without it nothing scheduled ever fires. The plain
# compose call keeps the override, which names the derived image.
quiet as_bot docker compose up -d chassis \
    || fail "Could not start the background service (the dispatcher)."
say "  Background service (dispatcher) is running."

# ---- 3. access list -----------------------------------------------------------

allowlisted() {
    python3 - "$ACCESS" "$PRINCIPAL" <<'PY' 2>/dev/null
import json, sys
d = json.load(open(sys.argv[1]))
sys.exit(0 if sys.argv[2] in (d.get("allowFrom") or []) else 1)
PY
}

step "4 of 6: who may talk to the bot"
if ! allowlisted; then
    say "  Adding you to the bot's access list."
    mapfile -t ids < <(grep -hE '^(INSTALLER_DISCORD_USER_ID|DISCORD_[A-Z]+_CHANNEL_ID)=[0-9]+$' "$CU/.env")
    quiet as_bot env "${ids[@]}" \
        bash "$CH/chassis/scripts/bootstrap-discord-access.sh" \
        || fail "Could not write the Discord access list."
fi
allowlisted || fail "The Discord access list does not include your Discord user id."
say "  You (Discord user $PRINCIPAL) can talk to the bot."

# ---- 4. Claude: plugin and first-run screens --------------------------------

step "5 of 6: Claude settings"
# Plugin install needs no login (checked on Claude Code 2.1.322). -f skips the
# override's ~/.claude.json bind, which the CLI cannot rename over.
if ! as_bot python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("enabledPlugins",{}).get(sys.argv[2]) else 1)' \
        "$H/.claude/settings.json" "$PLUGIN" 2>/dev/null; then
    quiet as_bot docker compose -f docker-compose.yml run --rm --no-deps chassis \
        claude plugin marketplace add "$MARKETPLACE" || fail "Could not add the Claude plugin marketplace."
    quiet as_bot docker compose -f docker-compose.yml run --rm --no-deps chassis \
        claude plugin install "$PLUGIN" --scope user || fail "Could not install the Discord plugin for Claude."
fi
# Pre-answers the screens before the login. Checked against Claude Code
# 2.1.322 in the chassis image: hasCompletedOnboarding skips the theme screen,
# the project's hasTrustDialogAccepted skips folder trust (the session runs in
# /app/customer), and the CLI itself migrates bypass acceptance to
# skipDangerousModePermissionPrompt in settings.json. MCP servers whose key is
# still a <PLACEHOLDER> start disabled instead of failing every session.
HAS_PAT=""
has_key GITHUB_PAT "$CU/.env" && HAS_PAT=1
as_bot env HAS_PAT="$HAS_PAT" python3 - "$H/.claude.json" "$H/.claude/settings.json" "$CU/.mcp.json" <<'PY' || fail "Could not write Claude's settings."
import json, os, re, sys

def load(p):
    try:
        with open(p) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}

def save(p, d):
    tmp = p + ".finish.tmp"
    with open(tmp, "w") as f:
        json.dump(d, f, indent=2)
    os.chmod(tmp, 0o600)
    try:
        os.replace(tmp, p)
    except OSError:
        # A bind-mounted file cannot be renamed over: write it in place.
        with open(p, "w") as f:
            json.dump(d, f, indent=2)
        os.unlink(tmp)

cj, sj, mcp = sys.argv[1:4]
if os.path.isdir(cj):
    sys.exit("~/.claude.json is a folder")
c = load(cj)
c["hasCompletedOnboarding"] = True
c.setdefault("theme", "dark")
c.setdefault("projects", {}).setdefault("/app/customer", {})["hasTrustDialogAccepted"] = True
# "Try the new fullscreen renderer?" (Claude Code 2.1.333) blocks the session
# until answered, so the first Discord message gets "typing" and nothing
# (behalfbot#366). The CLI stops asking once this count is high.
c["fullscreenUpsellSeenCount"] = max(int(c.get("fullscreenUpsellSeenCount") or 0), 99)
save(cj, c)

# GitHub: the sealed form writes GITHUB_PAT to the customer .env, and the
# entrypoint loads that file. Point the github MCP server at the variable
# rather than a literal copy of the token, and switch it on.
m = load(mcp)
servers = m.get("mcpServers") or {}
pat = os.environ.get("HAS_PAT") == "1"
if pat and "github" in servers:
    env = servers["github"].setdefault("env", {})
    if env.get("GITHUB_PERSONAL_ACCESS_TOKEN") != "${GITHUB_PAT}":
        env["GITHUB_PERSONAL_ACCESS_TOKEN"] = "${GITHUB_PAT}"
        save(mcp, m)

s = load(sj)
s["skipDangerousModePermissionPrompt"] = True
if servers and "enabledMcpjsonServers" not in s and "disabledMcpjsonServers" not in s:
    keyless = sorted(n for n, v in servers.items() if re.search(r"<[A-Z][A-Z0-9_]*>", json.dumps(v)))
    s["enabledMcpjsonServers"] = sorted(n for n in servers if n not in keyless)
    s["disabledMcpjsonServers"] = keyless
if pat and "github" in servers and "github" in (s.get("disabledMcpjsonServers") or []):
    s["disabledMcpjsonServers"] = [n for n in s["disabledMcpjsonServers"] if n != "github"]
    s["enabledMcpjsonServers"] = sorted(set(s.get("enabledMcpjsonServers") or []) | {"github"})
save(sj, s)
PY
if [[ -n "$HAS_PAT" ]]; then
    # gh reads GH_TOKEN; git gets an identity and gh as its credential helper.
    # $HOME in the container is not kept across restarts (only ~/.claude is
    # mounted), so git's global config lives under the customer home.
    grep -qE '^GH_TOKEN=' "$CU/.env" || as_bot bash -c 'printf "GH_TOKEN=\${GITHUB_PAT}\n" >> "$1"' _ "$CU/.env"
    grep -qE '^GIT_CONFIG_GLOBAL=' "$CU/.env" || as_bot bash -c 'printf "GIT_CONFIG_GLOBAL=/app/customer/state/gitconfig\n" >> "$1"' _ "$CU/.env"
    if [[ ! -s "$CU/state/gitconfig" ]]; then
        as_bot python3 - "$CU/.env" "$CU/state/gitconfig" <<'PY' >>"$LOG" 2>&1 || say "  (Could not look up the GitHub account; the assistant can set its git name later.)"
import json, re, sys, urllib.request
tok = ""
for line in open(sys.argv[1]):
    m = re.match(r"^(?:export )?GITHUB_PAT=['\"]?([^'\"\s]+)", line)
    if m:
        tok = m.group(1)
req = urllib.request.Request("https://api.github.com/user", headers={
    "Authorization": "Bearer " + tok, "User-Agent": "behalfbot-finish", "Accept": "application/vnd.github+json"})
u = json.load(urllib.request.urlopen(req, timeout=20))
login, uid = u["login"], u["id"]
with open(sys.argv[2], "w") as f:
    f.write(f"[user]\n\tname = {login}\n\temail = {uid}+{login}@users.noreply.github.com\n"
            "[credential \"https://github.com\"]\n\thelper = \n\thelper = !gh auth git-credential\n"
            "[init]\n\tdefaultBranch = main\n")
print(f"git identity set to {login}")
PY
    fi
    say "  GitHub token wired up for gh, git and the GitHub tools."
fi
say "  Discord plugin installed; Claude's first-run questions answered."

# ---- 5. keep-alive -------------------------------------------------------------

step "6 of 6: keep the bot running"
model_flag=""
[[ -n "$MODEL" ]] && model_flag=" --model $MODEL"
as_bot bash -c 'umask 022; cat > "$1.tmp" && chmod 755 "$1.tmp" && mv "$1.tmp" "$1"' _ "$UP" <<EOF || fail "Could not write $UP."
#!/usr/bin/env bash
# Written by behalfbot-finish. Starts $NAME's Claude session in tmux if it is
# not running; the $SESSION timer runs this every 5 minutes. While it is
# running, this only checks whether Claude's usage-limit menu is holding it,
# and keeps the conversation small (conversation-tidy.sh).
if tmux has-session -t $SESSION 2>/dev/null; then
    watch="$CH/chassis/scripts/usage-limit-watch.sh"
    [[ -f "\$watch" ]] && bash "\$watch" $SESSION --container $SESSION
    tidy="$CH/chassis/scripts/conversation-tidy.sh"
    [[ -f "\$tidy" ]] && bash "\$tidy" $SESSION --container $SESSION
    exit 0
fi
docker rm -f $SESSION >/dev/null 2>&1 || true
cd "$CH" || exit 1
exec tmux new-session -d -s $SESSION "docker compose run --rm -it -e DISABLE_AUTOUPDATER=1 --name $SESSION chassis claude --channels plugin:$PLUGIN --dangerously-skip-permissions --effort high$model_flag"
EOF

use_systemd="${FINISH_SYSTEMD:-}"
if [[ -z "$use_systemd" ]]; then
    if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null; then use_systemd=yes; else use_systemd=no; fi
fi
if [[ "$use_systemd" == yes ]]; then
    # KillMode=process: a oneshot's leftover processes are killed when it
    # exits, and the tmux server is exactly such a leftover.
    cat >"$UNIT_DIR/$SESSION.service" <<EOF
[Unit]
Description=$NAME Claude session (tmux $SESSION)
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$BOT
Environment=HOME=$H
ExecStart=$UP
KillMode=process
EOF
    cat >"$UNIT_DIR/$SESSION.timer" <<EOF
[Unit]
Description=Keep $NAME's Claude session running

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload >>"$LOG" 2>&1 || fail "systemctl daemon-reload failed."
    quiet systemctl enable --now "$SESSION.timer" || fail "Could not turn on the $SESSION timer."
    say "  The bot restarts on its own within 5 minutes if it stops, and after a reboot."
else
    say "  NOTE: this machine has no systemd, so the bot will NOT restart on its own"
    say "  after a reboot or a crash. Tell Jax in Discord: \"no systemd on my box\"."
fi
as_bot "$UP" || fail "Could not start the bot's session."
as_bot tmux has-session -t "$SESSION" 2>/dev/null || fail "The bot's session did not start."
say "  The bot's session is running."

# ---- 6. login --------------------------------------------------------------------

CREDS="$H/.claude/.credentials.json"
STAMP="$H/.claude/.finish-restarted"

restart_if_logged_in() {
    [[ -s "$CREDS" ]] || return 1
    if [[ ! -e "$STAMP" || "$CREDS" -nt "$STAMP" ]]; then
        # Claude ignores --channels until it is logged in, so the session that
        # did the login has Discord off. A fresh one has it on.
        as_bot tmux kill-session -t "$SESSION" 2>/dev/null
        as_bot docker rm -f "$SESSION" >/dev/null 2>&1
        as_bot "$UP" || fail "Could not restart the bot's session."
        as_bot touch "$STAMP"
    fi
    return 0
}

# A Claude Team or Enterprise seat blocks channels until the organization's
# Owner turns them on, and Claude then drops every Discord message silently
# (behalfbot#366). Look at the fresh session once and say so in plain words.
check_channels() {
    local i pane
    for i in 1 2 3 4 5 6; do
        sleep "${FINISH_CHECK_WAIT:-5}"
        pane="$(as_bot tmux capture-pane -p -t "$SESSION" 2>/dev/null)"
        if grep -q "blocked by org policy" <<<"$pane"; then
            say ""
            say "STOP: your Claude account is a company (Team or Enterprise) account, and"
            say "it does not allow Discord yet, so $NAME cannot read your messages."
            say "The account's Owner turns it on: claude.ai > Admin settings > Claude Code >"
            say "Channels. Then run  sudo behalfbot-finish  again."
            as_bot rm -f "$STAMP"
            return 1
        fi
        grep -q "Listening for channel messages" <<<"$pane" && return 0
    done
    return 0
}

# Says what is still missing, so "running" is never mistaken for "finished"
# (behalfbot#371). Not a failure of this script: the rest is set up together.
show_open_items() {
    local check="$CH/chassis/scripts/install-check.sh" out
    [[ -f "$check" ]] || return 0
    out="$(as_bot bash "$check" 2>/dev/null)"
    if [[ "$(tail -n 1 <<<"$out")" == READY* ]]; then
        say "Install check: everything is in place."
        return 0
    fi
    say ""
    say "$NAME is running, but the install is NOT finished. Still missing:"
    grep '^  MISSING' <<<"$out" | sed -E 's/^  MISSING +/  - /'
    say "$OP goes through these with you in Discord. Nothing to do here now."
}

say ""
if restart_if_logged_in; then
    check_channels || exit 1
    say "Claude is logged in and $NAME is running."
    show_open_items
    say "Send $NAME a message in Discord to say hello."
    exit 0
fi

say "Last step: log in to Claude. You will now see Claude's screen."
say "Type /login and press Enter, choose 1 (Claude account with subscription),"
say "open the link it shows on your phone or computer, approve, then paste the"
say "code back here and press Enter. When it says you are logged in, press"
say "Ctrl-b, let go, then press d. That leaves $NAME running."
if [[ -n "${FINISH_NO_ATTACH:-}" || ! -t 0 ]]; then
    say "(Not attaching: no keyboard on this run. To open it: sudo -iu $BOT tmux attach -t $SESSION)"
    exit 0
fi
say "Press Enter when you are ready."
read -r _
as_bot tmux attach -t "$SESSION"

say ""
if restart_if_logged_in; then
    say "Logged in. $NAME is restarting with Discord switched on."
    check_channels || exit 1
    say "In about a minute, send $NAME a message in Discord to say hello."
    show_open_items
else
    say "Claude is not logged in yet. Run  sudo behalfbot-finish  again to go back to it."
fi
