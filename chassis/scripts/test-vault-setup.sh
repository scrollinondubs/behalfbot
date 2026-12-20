#!/usr/bin/env bash
# Tests vault-setup.sh and vault.py against a real
# Vaultwarden and the real chassis image, in a throwaway compose project.
#
# Needs docker and the chassis image (CHASSIS_IMAGE, default
# ghcr.io/scrollinondubs/behalfbot:latest), so it is run by hand and not in CI:
#   TEST_DIR=$HOME/vault-test bash chassis/scripts/test-vault-setup.sh
# TEST_DIR must be a new or empty folder that docker can mount. It is left for
# you to delete. Containers and the volume are removed.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${CHASSIS_IMAGE:-ghcr.io/scrollinondubs/behalfbot:latest}"
ROOT="${TEST_DIR:?set TEST_DIR to a new folder docker can mount}"
[[ -z "$(ls -A "$ROOT" 2>/dev/null)" ]] || { echo "TEST_DIR is not empty" >&2; exit 2; }
mkdir -p "$ROOT/home/behalfbot" "$ROOT/home/.behalfbot/secrets" "$ROOT/home/.claude/channels/discord"
export DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" ALLOW_ROOT_FOR_TEST=1
export HOME="$ROOT/home"
# Compose prefers these from the shell over the test's own .env.
unset CUSTOMER_HOME VAULT_CONTAINER VAULT_COMPOSE_DIR VAULTWARDEN_ADMIN_TOKEN
CU="$HOME/.behalfbot" BOT=vaulttest-discord PROJECT=vaulttest
MASTER='correct % horse "battery" $taple'   # characters that break naive quoting

PASS=0 FAIL=0
check() { if eval "$2"; then PASS=$((PASS + 1)); echo "  ok   $1"; else FAIL=$((FAIL + 1)); echo "  FAIL $1"; fi; }
compose() { docker compose --project-directory "$HOME/behalfbot" "$@"; }
trap 'compose down -v >/dev/null 2>&1' EXIT

cat >"$HOME/behalfbot/docker-compose.yml" <<E
name: $PROJECT
services:
  vaultwarden:
    image: vaultwarden/server:1.32.5
    environment:
      ADMIN_TOKEN: \${VAULTWARDEN_ADMIN_TOKEN:?}
      SIGNUPS_ALLOWED: "false"
      INVITATIONS_ALLOWED: "true"
      ROCKET_PORT: 80
    volumes: ["vault-data:/data"]
  bot:
    image: $IMAGE
    container_name: $BOT
    entrypoint: ["sleep", "3600"]
    volumes: ["$CU:/app/customer", "$HOME/.claude:/home/chassis/.claude"]
volumes:
  vault-data:
E
echo "VAULTWARDEN_ADMIN_TOKEN=admin-token-for-the-test" >"$HOME/behalfbot/.env"
cat >"$CU/.env" <<'E'
# keys
INSTANCE_NAME=Zoe
OPENAI_API_KEY=sk-value-one
export NOTION_API_TOKEN="ntn value % two"
GITHUB_PAT=<GITHUB_PAT>
GH_TOKEN=${GITHUB_PAT}
OPS_WEBHOOK_URL=https://example.org/hook?a=1&b=2
E
echo "DISCORD_BOT_TOKEN=bot.token-three" >"$HOME/.claude/channels/discord/.env"
printf '#!/bin/bash\nif tmux has-session -t x 2>/dev/null; then exit 0; fi\n' >"$HOME/$BOT-up.sh"
compose up -d bot >/dev/null 2>&1 || { echo "could not start the test containers" >&2; exit 2; }
setup() { printf '%s\n' "$@" | bash "$SRC/vault-setup.sh" 2>&1; }
vault() { docker exec -i "$BOT" python3 /app/customer/scripts/vault.py "$@" 2>/dev/null; }

echo "1. what the owner can get wrong"
out="$(setup "not-an-email")"; rc=$?
check "bad email: stops" '[[ $rc -eq 1 ]] && grep -q "email address" <<<"$out"'
out="$(setup zoe@example.org short short)"; rc=$?
check "short password: stops" '[[ $rc -eq 1 ]] && grep -q "12 characters" <<<"$out"'
out="$(setup zoe@example.org "$MASTER" "${MASTER}x")"; rc=$?
check "typo: stops, nothing kept" '[[ $rc -eq 1 && ! -e "$CU/secrets/vault/login.json" ]] && grep -q "not the same" <<<"$out"'

echo "2. set up"
out="$(setup Zoe@Example.org "$MASTER" "$MASTER")"; rc=$?
[[ $rc -eq 0 ]] || echo "$out"
check "exits 0, account created" '[[ $rc -eq 0 ]] && grep -q "account ready (created)" <<<"$out"'
check "copied the four real keys, by name" 'grep -q "Done. 4 keys" <<<"$out" && grep -q "   DISCORD_BOT_TOKEN" <<<"$out"'
check "placeholders, references and settings left out" '! grep -qE "   (GITHUB_PAT|GH_TOKEN|INSTANCE_NAME)" <<<"$out"'
check "no value or password printed" '! grep -qE "sk-value-one|ntn value|token-three|battery|admin-token" <<<"$out"'
check "vault files readable only by the bot user" '[[ -z "$(find "$CU/secrets/vault" -type f \( -perm -040 -o -perm -004 \))" ]]'

echo "3. the bot uses it"
check "list" '[[ "$(vault list | sort | xargs)" == "DISCORD_BOT_TOKEN NOTION_API_TOKEN OPENAI_API_KEY OPS_WEBHOOK_URL" ]]'
check "get gives the exact value" '[[ "$(vault get NOTION_API_TOKEN)" == "ntn value % two" && "$(vault get OPS_WEBHOOK_URL)" == "https://example.org/hook?a=1&b=2" ]]'
check "put adds" 'printf "new-value" | vault put NEW_TOKEN && [[ "$(vault get NEW_TOKEN)" == new-value ]]'
check "put changes, without a second copy" 'printf "newer" | vault put NEW_TOKEN && [[ "$(vault get NEW_TOKEN)" == newer && "$(vault list | grep -c "^NEW_TOKEN$")" -eq 1 ]]'
check "get of an unknown name fails" '! vault get NOPE'

check "put refuses an empty value" '! printf "" | vault put EMPTY && ! vault get EMPTY'

echo "4. after the container is replaced"
compose rm -sf bot >/dev/null 2>&1; compose up -d bot >/dev/null 2>&1
check "still opens" 'vault check && [[ "$(vault get OPENAI_API_KEY)" == sk-value-one ]]'

echo "5. run again after a key changed"
sed -i.x 's/sk-value-one/sk-rotated/' "$CU/.env"
out="$(setup)"; rc=$?
check "asks nothing, updates the key" '[[ $rc -eq 0 ]] && grep -q "account ready (exists)" <<<"$out" && [[ "$(vault get OPENAI_API_KEY)" == sk-rotated ]]'

echo "6. the vault and the key files stay in step"
check "the start script does it every 5 minutes, once" '[[ "$(grep -c "vault.py sync" "$HOME/$BOT-up.sh")" -eq 1 ]] && bash -n "$HOME/$BOT-up.sh"'
before="$(grep -vE "^(OPENAI|OPS)" "$CU/.env")"
printf "it's \$new & (odd)" | vault put OPENAI_API_KEY
check "changed in the vault: file follows, safe to source" '[[ "$(set -a; . "$CU/.env" 2>/dev/null; printf "%s" "$OPENAI_API_KEY")" == "it'"'"'s \$new & (odd)" ]]'
check "every other line untouched" '[[ "$(grep -vE "^(OPENAI|OPS|NEW_TOKEN)" "$CU/.env")" == "$(grep -v "^NEW_TOKEN" <<<"$before")" ]]'
printf "bot.rotated" | vault put DISCORD_BOT_TOKEN
check "the Discord token goes to the plugin file, not to .env" 'grep -qx "DISCORD_BOT_TOKEN=bot.rotated" "$HOME/.claude/channels/discord/.env" && ! grep -q DISCORD_BOT_TOKEN "$CU/.env"'
sed -i.x 's|^OPS_WEBHOOK_URL=.*|OPS_WEBHOOK_URL=https://example.org/hook2|' "$CU/.env"; echo "STRIPE_KEY=from-the-form" >>"$CU/.env"
sleep 3   # a Mac shares files into containers with a short delay
synced="$(vault sync)"
check "changed or added in a file: vault follows" '[[ "$(vault get OPS_WEBHOOK_URL)" == https://example.org/hook2 && "$(vault get STRIPE_KEY)" == from-the-form ]] || { echo "$synced"; false; }'
check "nothing changed: says nothing" '[[ -z "$(vault sync)" ]]'
printf "sk-ant" | vault put ANTHROPIC_API_KEY
check "never turns on paid API use" '! grep -q ANTHROPIC "$CU/.env" && [[ "$(vault get ANTHROPIC_API_KEY)" == sk-ant ]]'
check "key files stay private" '[[ -z "$(find "$CU/.env" "$CU/secrets/vault" "$HOME/.claude/channels/discord/.env" -type f \( -perm -040 -o -perm -004 \))" ]]'
cp "$CU/.env" "$ROOT/env-before"; compose stop vaultwarden >/dev/null 2>&1
check "vault down: fails, files untouched" '! vault sync && cmp -s "$ROOT/env-before" "$CU/.env"'
compose start vaultwarden >/dev/null 2>&1; sleep 4

echo "7. account exists, wrong password"
mv "$CU/secrets/vault" "$CU/secrets/vault-old"
out="$(setup zoe@example.org "another password 1" "another password 1")"; rc=$?
check "stops, keeps no wrong password" '[[ $rc -eq 1 && ! -e "$CU/secrets/vault/login.json" ]] && grep -q "could not open the vault" <<<"$out"'

echo; echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
