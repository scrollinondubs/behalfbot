#!/usr/bin/env bash
# vault-setup.sh - give a managed install its own Vaultwarden (behalfbot#371).
#
# The OWNER runs this, on the server, as the bot user, because it asks for the
# vault's master password and nobody else should see that:
#   bash ~/behalfbot/chassis/scripts/vault-setup.sh
#
#   1. starts Vaultwarden, reachable only from this server
#   2. asks for an email and a new master password, and creates the account
#   3. gives the bot its way in (scripts/vault.py)
#   4. copies the bot's keys into the vault, reads each one back, and from then
#      on keeps the vault and the bot's key files in step every 5 minutes
#
# The bot has to open the vault by itself at night, so the master password is
# kept on this server in a file only the bot's user can read. The vault is
# therefore for the bot's keys. It is not the place for the owner's own
# passwords, and the script says so.
#
# Same model as the reference install: the vault is where keys are kept and
# changed, and the bot loads them from a file only its user can read. Does not
# restart the bot. Safe to run again. Prints key names, never values.
#
# Exit: 0 done, 1 something failed. Tests: chassis/scripts/test-vault-setup.sh

set -uo pipefail
umask 077

fail() { echo; echo "Stopped: $1" >&2; exit 1; }

[[ "$(id -u)" -ne 0 || "${ALLOW_ROOT_FOR_TEST:-}" == 1 ]] || fail "run this as the bot's user, not root"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHASSIS="${VAULT_COMPOSE_DIR:-$HOME/behalfbot}"
CU="${CUSTOMER_HOME:-$HOME/.behalfbot}"
URL="http://vaultwarden"   # inside the install's own docker network
[[ -d "$CU" && -f "$CHASSIS/docker-compose.yml" ]] || fail "no install here. Is this the bot's user?"
SESSION="${VAULT_CONTAINER:-}"
if [[ -z "$SESSION" ]]; then
    for f in "$HOME"/*-discord-up.sh; do [[ -f "$f" ]] && SESSION="$(basename "$f" -up.sh)" && break; done
fi
docker exec "$SESSION" true 2>/dev/null || fail "the bot's session is not running, start the bot first"

# Value of KEY in a dotenv file, into a variable. Never echoed.
read_key() { grep -E "^(export )?$2=" "$1" 2>/dev/null | tail -1 | sed -E "s/^(export )?$2=//; s/^([\"'])(.*)\1\$/\2/"; }

echo "1. Starting the vault"
admin_token="$(read_key "$CHASSIS/.env" VAULTWARDEN_ADMIN_TOKEN)"
[[ -n "$admin_token" ]] || fail "VAULTWARDEN_ADMIN_TOKEN is not set in $CHASSIS/.env"
(cd "$CHASSIS" && docker compose up -d vaultwarden >/dev/null 2>&1) || fail "Vaultwarden did not start"
up=""
for _ in $(seq 30); do
    docker exec "$SESSION" curl -fsS -o /dev/null "$URL/alive" 2>/dev/null && up=1 && break
    sleep 1
done
[[ -n "$up" ]] || fail "Vaultwarden started but does not answer"
echo "   running, reachable only from this server"

V="$CU/secrets/vault"
mkdir -p "$V" "$CU/scripts"
chmod 700 "$V"

echo "2. Your vault account"
again=""   # set when the account from an earlier run is used
if [[ -s "$V/login.json" ]]; then
    again=1
    email="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["email"])' "$V/login.json")"
    password="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["password"])' "$V/login.json")"
    echo "   using the account from last time"
else
    echo "   This vault is for your bot's keys. The bot can open it, so do not keep"
    echo "   your own passwords in it, and do not reuse a password you already have."
    read -r -p "   Email: " email
    email="$(tr '[:upper:]' '[:lower:]' <<<"${email//[[:space:]]/}")"
    [[ "$email" =~ ^[^@]+@[^@]+\.[^@]+$ ]] || fail "that does not look like an email address"
    read -rs -p "   New master password (12 characters or more, nothing shows while you type): " password; echo
    [[ ${#password} -ge 12 ]] || fail "the master password needs 12 characters or more"
    read -rs -p "   The same again: " repeat; echo
    [[ "$password" == "$repeat" ]] || fail "the two passwords are not the same"
    unset repeat
fi
E="$email" P="$password" U="$URL" python3 -c '
import json, os, sys
json.dump({"url": os.environ["U"], "email": os.environ["E"], "password": os.environ["P"]}, open(sys.argv[1], "w"))' "$V/login.json" ||
    fail "could not write $V/login.json"
unset password
cp "$DIR/vault.py" "$CU/scripts/vault.py" && chmod 755 "$CU/scripts/vault.py" || fail "could not copy vault.py"
vault() { docker exec -i "$SESSION" python3 /app/customer/scripts/vault.py "$@"; }
result="$(A="$admin_token" python3 -c 'import json, os; print(json.dumps({"admin_token": os.environ["A"]}))' | vault register 2>&1)" ||
    { [[ -n "$again" ]] || rm -f "$V/login.json"; fail "could not create the account: $result"; }
unset admin_token
echo "   account ready ($result)"

echo "3. The bot's way in"
if ! reason="$(vault check </dev/null 2>&1)"; then
    [[ -n "$again" ]] || rm -f "$V/login.json"
    fail "the bot could not open the vault ($reason). If the account existed already, this was not its password. Run this again"
fi
echo "   the bot can open the vault"

echo "4. Bringing the bot's keys and the vault in step"
changes="$(vault sync </dev/null 2>&1)" || fail "not every key was saved: $(tail -1 <<<"$changes")"
[[ -z "$changes" ]] || sed 's/^/   /' <<<"$changes"
count="$(vault list </dev/null | grep -c .)"
# From now on ~/<bot>-discord-up.sh does this every 5 minutes.
UP="$HOME/$SESSION-up.sh"
if [[ -f "$UP" ]] && ! grep -q 'vault.py sync' "$UP"; then
    at="$(grep -n 'tmux has-session' "$UP" | head -1 | cut -d: -f1)"
    [[ -n "$at" ]] || fail "no 'tmux has-session' line in $UP, so the keys would not stay in step"
    {
        head -n "$((at - 1))" "$UP"
        echo "# Keep the bot's keys the same as in its vault."
        echo "docker exec $SESSION python3 /app/customer/scripts/vault.py sync >/dev/null 2>&1"
        tail -n "+$at" "$UP"
    } >"$UP.new"
    bash -n "$UP.new" || { rm -f "$UP.new"; fail "could not edit $UP"; }
    chmod 755 "$UP.new"
    cp -p "$UP" "$UP.bak-vault" && mv "$UP.new" "$UP" || fail "could not edit $UP"
fi

echo
echo "Done. $count keys are in the vault, each one read back and checked."
echo "Change a key in the vault and the bot's key file follows within 5 minutes."
echo "The bot itself uses it from its next start."
echo "Keep the master password somewhere safe of your own. To look inside from your"
echo "computer, run this there, leave it open, and go to http://localhost:8222"
echo "  ssh -L 8222:localhost:8222 root@<this server's address>"
