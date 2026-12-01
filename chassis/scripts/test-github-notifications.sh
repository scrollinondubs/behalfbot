#!/usr/bin/env bash
# test-github-notifications.sh - behavioural tests for
# gather-github-notifications.sh.
#
# Stubs `curl` on PATH: the stub serves a fixture body and an HTTP code, and
# records its argv and the header file it was handed. No network.
#
# The load-bearing cases:
#   - unread participating notifications become {count, items} with the fields
#     the prompt reads
#   - every failure degrades to count 0 with an `error`, so a broken token or a
#     GitHub outage never fires the model, and each failure says which it is
#   - the token reaches curl only through the header file: never in argv
#     (visible in ps) and never in the gather's output
#
# Exit 0 all pass, 1 on failure, 2 harness error.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATHER="$SCRIPT_DIR/gather-github-notifications.sh"
[[ -f "$GATHER" ]] || { echo "test-github-notifications: missing $GATHER" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "test-github-notifications: jq required" >&2; exit 2; }

fail=0
pass=0
ok() { pass=$((pass + 1)); }
bad() { echo "FAIL: $1"; fail=$((fail + 1)); }
check() { if [[ "$1" == "$2" ]]; then ok; else bad "$3 (expected '$2', got '$1')"; fi; }

TMP="$(mktemp -d)"
wipe_dir() {
    [[ -n "${1:-}" && -d "$1" ]] || return 0
    find "$1" -mindepth 1 -delete 2>/dev/null || true
}
cleanup() { wipe_dir "$TMP"; rmdir "$TMP" 2>/dev/null || true; }
trap cleanup EXIT

BIN="$TMP/bin"
STATE="$TMP/stub"
HOME_DIR="$TMP/home"
mkdir -p "$BIN" "$STATE" "$HOME_DIR"

cat > "$BIN/curl" <<'STUB'
#!/usr/bin/env bash
state="${STUB_STATE:?}"
printf '%s\n' "$@" > "$state/argv"
: > "$state/headers"
out=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        -H) if [[ "$2" == @* ]]; then cat "${2#@}" >> "$state/headers"; else printf '%s\n' "$2" >> "$state/headers"; fi; shift 2 ;;
        *) shift ;;
    esac
done
[[ -f "$state/exit" ]] && exit "$(cat "$state/exit")"
cat "$state/body" > "$out"
printf '%s' "$(cat "$state/code")"
STUB
chmod +x "$BIN/curl"

JQ_DIR="$(dirname "$(command -v jq)")"
SAFE_PATH="$BIN:$JQ_DIR:/usr/bin:/bin"
TOKEN="ghp_TESTTOKEN0123456789"

serve() {
    printf '%s' "$1" > "$STATE/code"
    printf '%s' "$2" > "$STATE/body"
    rm -f "$STATE/exit"
}
run() {
    env -i PATH="$SAFE_PATH" HOME="$TMP" STUB_STATE="$STATE" CUSTOMER_HOME="$HOME_DIR" "$@" bash "$GATHER"
}

FIXTURE='[
 {"id":"111","reason":"mention","unread":true,"updated_at":"2026-12-01T09:00:00Z",
  "subject":{"title":"Ruling on the schema","url":"https://api.github.com/repos/acme/app/issues/55","type":"Issue"},
  "repository":{"full_name":"acme/app"}},
 {"id":"222","reason":"review_requested","unread":true,"updated_at":"2026-12-01T10:00:00Z",
  "subject":{"title":"Add checkout","url":"https://api.github.com/repos/acme/app/pulls/54","type":"PullRequest"},
  "repository":{"full_name":"acme/app"}}
]'

# 1. No token anywhere: silent skip, no request made.
serve 200 "$FIXTURE"
rm -f "$STATE/argv"
out="$(run)"
check "$(jq -r .count <<<"$out")" "0" "no token: count 0"
check "$(jq -r .skipped <<<"$out")" "GITHUB_PAT not set" "no token: says skipped"
[[ ! -f "$STATE/argv" ]] && ok || bad "no token: curl is never called"

# 2. Token in the environment, two notifications.
out="$(run GITHUB_PAT="$TOKEN")"
check "$(jq -r .count <<<"$out")" "2" "two unread notifications counted"
check "$(jq -c '.items[0] | {thread_id, reason, repo, type, title, api_url, updated_at}' <<<"$out")" \
    '{"thread_id":"111","reason":"mention","repo":"acme/app","type":"Issue","title":"Ruling on the schema","api_url":"https://api.github.com/repos/acme/app/issues/55","updated_at":"2026-12-01T09:00:00Z"}' \
    "item carries the fields the prompt reads"
grep -q 'notifications?participating=true' "$STATE/argv" && ok || bad "asks for participating notifications only"
grep -qF "Authorization: Bearer $TOKEN" "$STATE/headers" && ok || bad "token sent as a bearer header"
grep -qF "$TOKEN" "$STATE/argv" && bad "token must never be in curl's argv" || ok
grep -qF "$TOKEN" <<<"$out" && bad "token must never be in the output" || ok

# 3. Token from .env.baked wins over .env; quotes stripped.
printf 'OTHER=1\nGITHUB_PAT="baked-token"\n' > "$HOME_DIR/.env.baked"
printf 'GITHUB_PAT=raw-token\n' > "$HOME_DIR/.env"
run >/dev/null
grep -qF "Bearer baked-token" "$STATE/headers" && ok || bad ".env.baked is preferred and quotes are stripped"
rm -f "$HOME_DIR/.env.baked"
run >/dev/null
grep -qF "Bearer raw-token" "$STATE/headers" && ok || bad ".env is the fallback"
run GITHUB_PAT="$TOKEN" >/dev/null
grep -qF "Bearer $TOKEN" "$STATE/headers" && ok || bad "the environment wins over the files"
rm -f "$HOME_DIR/.env"

# 4. Nothing unread.
serve 200 '[]'
check "$(run GITHUB_PAT="$TOKEN")" '{"count":0,"trusted_logins":[],"items":[]}' "empty inbox is count 0, no trusted logins configured"

# 4b. Trusted logins reach the prompt through the payload, trimmed.
check "$(run GITHUB_PAT="$TOKEN" GITHUB_TRUSTED_LOGINS=' principal-user , operator-bot ,' | jq -c .trusted_logins)" \
    '["principal-user","operator-bot"]' "trusted logins from the environment, trimmed"
printf 'GITHUB_TRUSTED_LOGINS="from-file"\n' > "$HOME_DIR/.env.baked"
check "$(run GITHUB_PAT="$TOKEN" | jq -c .trusted_logins)" '["from-file"]' "trusted logins from .env.baked"
rm -f "$HOME_DIR/.env.baked"

# 5. Every failure is count 0 with a distinct error.
expect_error() {
    local out
    out="$(run GITHUB_PAT="$TOKEN")"
    check "$(jq -r .count <<<"$out")" "0" "$1: count 0"
    jq -e --arg p "$2" '.error | test($p)' >/dev/null <<<"$out" && ok || bad "$1: error should match '$2', got $out"
}
serve 401 '{"message":"Bad credentials"}';        expect_error "401" "401"
serve 403 '{"message":"Resource not accessible"}'; expect_error "403" "classic PAT"
serve 502 'bad gateway';                           expect_error "502" "HTTP 502"
serve 200 'not json';                              expect_error "garbage body" "did not parse"
serve 200 '{"message":"weird"}';                   expect_error "object body" "did not parse"
serve 200 "$FIXTURE"; echo 6 > "$STATE/exit";      expect_error "network failure" "network"

echo "test-github-notifications: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
