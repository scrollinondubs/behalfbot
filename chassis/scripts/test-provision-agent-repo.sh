#!/usr/bin/env bash
# test-provision-agent-repo.sh - behavioural tests for provision-agent-repo.sh.
#
# Stubs `curl` on PATH (the GitHub API): each route answers from a fixture and
# every call's argv, headers and body are recorded. git is real; the "GitHub"
# remote is a local bare repo reached through GITHUB_GIT_URL=file://...
# No network.
#
# The load-bearing cases:
#   - a fresh box: private repo created, operator invited, CUSTOMER_HOME
#     initialised, and the pushed tree holds the work but none of .env, .mcp.json,
#     inbox/, logs/ or data/
#   - re-running changes nothing on GitHub and still succeeds
#   - no token: skipped, no API call
#   - refusals: a public repo, origin pointing elsewhere, secret-shaped content
#     staged, a bad operator login
#   - the token is never in curl's argv, .git/config, the pushed tree or the output
#
# Exit 0 all pass, 1 on failure, 2 harness error.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SUT="$SCRIPT_DIR/provision-agent-repo.sh"
[[ -f "$SUT" ]] || { echo "test-provision-agent-repo: missing $SUT" >&2; exit 2; }
for t in jq git; do command -v "$t" >/dev/null 2>&1 || { echo "test-provision-agent-repo: $t required" >&2; exit 2; }; done

fail=0
pass=0
ok() { pass=$((pass + 1)); }
bad() { echo "FAIL: $1"; fail=$((fail + 1)); }
check() { if [[ "$1" == "$2" ]]; then ok; else bad "$3 (expected '$2', got '$1')"; fi; }
absent() { if grep -rqF -- "$TOKEN" "$1" 2>/dev/null; then bad "$2: token found in $1"; else ok; fi; }

TMP="$(mktemp -d)"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

BIN="$TMP/bin"
mkdir -p "$BIN"

cat > "$BIN/curl" <<'STUB'
#!/usr/bin/env bash
state="${STUB_STATE:?}"
n=$(( $(cat "$state/n" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$state/n"
printf '%s\n' "$@" > "$state/argv.$n"
: > "$state/headers.$n"
out="" method=GET url="" data=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        -X) method="$2"; shift 2 ;;
        -w|--max-time) shift 2 ;;
        --data) data="$2"; shift 2 ;;
        -H) if [[ "$2" == @* ]]; then cat "${2#@}" >> "$state/headers.$n"; else printf '%s\n' "$2" >> "$state/headers.$n"; fi; shift 2 ;;
        -*) shift ;;
        *) url="$1"; shift ;;
    esac
done
printf '%s' "$data" > "$state/data.$n"
path="${url#https://api.test}"
echo "$method $path" >> "$state/calls"
key="$(printf '%s %s' "$method" "$path" | tr -c 'A-Za-z0-9' '_')"
f="$state/routes/$key"
if [[ -f "$f" ]]; then
    head -1 "$f" | tr -d '\n' > "$state/code"
    tail -n +2 "$f" > "$out"
else
    printf '404' > "$state/code"
    printf '{"message":"Not Found"}' > "$out"
fi
cat "$state/code"
STUB
chmod +x "$BIN/curl"

# A git shim in front of real git: records every invocation's argv, so the
# token can be shown never to be on a git command line either.
REAL_GIT="$(command -v git)"
cat > "$BIN/git" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "\$@" >> "\${STUB_STATE:?}/git-argv"
exec "$REAL_GIT" "\$@"
SHIM
chmod +x "$BIN/git"

JQ_DIR="$(dirname "$(command -v jq)")"
SAFE_PATH="$BIN:$JQ_DIR:/usr/bin:/bin"
TOKEN="ghp_TESTTOKEN0123456789abcdefABCDEF"

# Fresh case dir: STATE (stub), HOME_DIR (CUSTOMER_HOME), GH (bare remotes).
setup() {
    CASE="$TMP/case$1"
    STATE="$CASE/stub"; HOME_DIR="$CASE/home"; GH="$CASE/gh"
    mkdir -p "$STATE/routes" "$HOME_DIR" "$GH/agentbot"
    git init -q --bare "$GH/agentbot/behalfbot-test.git"
}
route() { # route METHOD PATH CODE [BODY]
    local key
    key="$(printf '%s %s' "$1" "$2" | tr -c 'A-Za-z0-9' '_')"
    printf '%s\n%s' "$3" "${4:-}" > "$STATE/routes/$key"
}
fresh_routes() {
    route GET /user 200 '{"login":"agentbot","id":7}'
    route POST /user/repos 201 '{"full_name":"agentbot/behalfbot-test","private":true}'
    route GET /repos/agentbot/behalfbot-test/invitations?per_page=100 200 '[]'
    route PUT /repos/agentbot/behalfbot-test/collaborators/jacketyjax 201 '{"id":1}'
}
existing_routes() {
    route GET /user 200 '{"login":"agentbot","id":7}'
    route GET /repos/agentbot/behalfbot-test 200 '{"private":true}'
    route GET /repos/agentbot/behalfbot-test/collaborators/jacketyjax 204 ''
}
seed_home() {
    mkdir -p "$HOME_DIR"/{skills,data,inbox/operator,logs,state}
    printf 'GITHUB_PAT=%s\n' "$TOKEN" > "$HOME_DIR/.env"
    printf 'GITHUB_PAT=%s\n' "$TOKEN" > "$HOME_DIR/.env.baked"
    printf 'GITHUB_PAT=\n' > "$HOME_DIR/.env.example"
    printf '{"mcpServers":{}}\n' > "$HOME_DIR/.mcp.json"
    printf '# skill\n' > "$HOME_DIR/skills/a.md"
    printf 'hello\n' > "$HOME_DIR/CLAUDE.md"
    printf 'a,b\n1,2\n' > "$HOME_DIR/data/dump.csv"
    printf 'msg\n' > "$HOME_DIR/inbox/operator/m.md"
    printf 'log\n' > "$HOME_DIR/logs/x.log"
    printf '{}\n' > "$HOME_DIR/state/s.json"
}
run() {
    env -i PATH="$SAFE_PATH" HOME="$CASE" STUB_STATE="$STATE" CUSTOMER_HOME="$HOME_DIR" \
        GITHUB_API_URL=https://api.test GITHUB_GIT_URL="file://$GH" AGENT_REPO_NAME=behalfbot-test \
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "$@" bash "$SUT"
}
calls() { cat "$STATE/calls" 2>/dev/null; }
no_writes() { if grep -qE '^(POST|PUT) ' "$STATE/calls" 2>/dev/null; then bad "$1: a write reached GitHub before the local refusal"; else ok; fi; }
pushed_files() { git --git-dir="$GH/agentbot/behalfbot-test.git" ls-tree -r --name-only main 2>/dev/null | sort | paste -sd ' ' -; }

# ---- 1. no token: skipped, no API call --------------------------------------------
setup 1
out="$(run)"
check "$(jq -r .status <<<"$out")" skipped "no token: status"
[[ "$(jq -r .reason <<<"$out")" == *GITHUB_PAT* ]] && ok || bad "no token: reason names GITHUB_PAT ($out)"
check "$(calls | wc -l | tr -d ' ')" 0 "no token: no API call"
[[ -d "$HOME_DIR/.git" ]] && bad "no token: git init ran anyway" || ok

# ---- 2. fresh box -----------------------------------------------------------------
setup 2; seed_home; fresh_routes
printf 'GITHUB_PAT=\n' > "$HOME_DIR/.env"   # .env.baked wins over a blank .env
out="$(run)"
check "$(jq -r .status <<<"$out")" ok "fresh: status ($out)"
check "$(jq -r .repo <<<"$out")" agentbot/behalfbot-test "fresh: repo"
check "$(jq -r .created <<<"$out")" true "fresh: created"
check "$(jq -r .collaborator <<<"$out")" invited "fresh: operator invited"
check "$(jq -r .git_init <<<"$out")" true "fresh: git init"
check "$(jq -r .commit <<<"$out")" created "fresh: initial commit"
check "$(pushed_files)" ".env.example .gitignore CLAUDE.md skills/a.md" "fresh: pushed tree holds the work and nothing secret"
check "$(calls | paste -sd '|' -)" "GET /user|GET /repos/agentbot/behalfbot-test|POST /user/repos|GET /repos/agentbot/behalfbot-test/collaborators/jacketyjax|GET /repos/agentbot/behalfbot-test/invitations?per_page=100|PUT /repos/agentbot/behalfbot-test/collaborators/jacketyjax" "fresh: API calls in order"
post_n="$(grep -n '^POST /user/repos$' "$STATE/calls" | cut -d: -f1)"
check "$(jq -r .private "$STATE/data.$post_n")" true "fresh: repo created private"
check "$(jq -r .name "$STATE/data.$post_n")" behalfbot-test "fresh: repo name"
grep -qF "Authorization: Bearer $TOKEN" "$STATE/headers.1" && ok || bad "fresh: token not sent in the header file"
for a in "$STATE"/argv.*; do absent "$a" "fresh: curl argv"; done
absent "$HOME_DIR/.git/config" "fresh: .git/config"
absent "$STATE/git-argv" "fresh: git argv"
grep -qx push "$STATE/git-argv" && ok || bad "fresh: the git shim did not see the push"
[[ "$out" == *"$TOKEN"* ]] && bad "fresh: token in output" || ok
check "$(git --git-dir="$GH/agentbot/behalfbot-test.git" grep -c -F "$TOKEN" main 2>/dev/null | wc -l | tr -d ' ')" 0 "fresh: token not in pushed tree"
for r in '.env' '.env.*' '!.env.example' '.mcp.json' 'inbox/' 'logs/' 'data/' 'state/' 'memory/' 'rbw/'; do
    grep -qxF -- "$r" "$HOME_DIR/.gitignore" && ok || bad "fresh: .gitignore lacks $r"
done
check "$(git -C "$HOME_DIR" remote get-url origin)" "file://$GH/agentbot/behalfbot-test.git" "fresh: origin set"
check "$(git -C "$HOME_DIR" rev-parse --abbrev-ref '@{u}' 2>/dev/null)" origin/main "fresh: upstream set"

# ---- 3. re-run on the same box: idempotent ---------------------------------------
: > "$STATE/calls"; rm -f "$STATE/routes/"*; existing_routes
head_before="$(git -C "$HOME_DIR" rev-parse HEAD)"
rules_before="$(wc -l < "$HOME_DIR/.gitignore")"
out="$(run)"
check "$(jq -r .status <<<"$out")" ok "re-run: status ($out)"
check "$(jq -r .created <<<"$out")" false "re-run: repo not created again"
check "$(jq -r .collaborator <<<"$out")" already "re-run: collaborator already there"
check "$(jq -r .git_init <<<"$out")" false "re-run: no second git init"
check "$(jq -r .commit <<<"$out")" existing "re-run: no new commit"
check "$(git -C "$HOME_DIR" rev-parse HEAD)" "$head_before" "re-run: HEAD unchanged"
check "$(wc -l < "$HOME_DIR/.gitignore")" "$rules_before" "re-run: .gitignore not appended twice"
grep -qE '^(POST|PUT) ' "$STATE/calls" && bad "re-run: a write call reached GitHub" || ok

# ---- 4. pending invite: no second invite -----------------------------------------
setup 4; seed_home
route GET /user 200 '{"login":"agentbot","id":7}'
route GET /repos/agentbot/behalfbot-test 200 '{"private":true}'
route GET /repos/agentbot/behalfbot-test/invitations?per_page=100 200 '[{"invitee":{"login":"JacketyJax"}}]'
out="$(run)"
check "$(jq -r .collaborator <<<"$out")" pending "pending invite: reported"
grep -q '^PUT ' "$STATE/calls" && bad "pending invite: invited again" || ok

# ---- 5. existing public repo: refused, nothing pushed -----------------------------
setup 5; seed_home
route GET /user 200 '{"login":"agentbot","id":7}'
route GET /repos/agentbot/behalfbot-test 200 '{"private":false}'
out="$(run)"
check "$(jq -r .status <<<"$out")" error "public repo: status"
check "$(jq -r .stage <<<"$out")" repo "public repo: stage"
check "$(pushed_files)" "" "public repo: nothing pushed"
no_writes "public repo"
[[ -d "$HOME_DIR/.git" ]] && bad "public repo: CUSTOMER_HOME touched" || ok

# ---- 6. an existing .gitignore is kept and appended to -----------------------------
setup 6; seed_home; fresh_routes
printf 'my-own-rule/\n.env\n' > "$HOME_DIR/.gitignore"
out="$(run)"
check "$(jq -r .status <<<"$out")" ok "own .gitignore: status ($out)"
check "$(head -1 "$HOME_DIR/.gitignore")" "my-own-rule/" "own .gitignore: first line kept"
check "$(grep -cxF '.env' "$HOME_DIR/.gitignore")" 1 "own .gitignore: no duplicate rule"
grep -qxF 'inbox/' "$HOME_DIR/.gitignore" && ok || bad "own .gitignore: missing rules appended"

# ---- 7. secret-shaped content staged: refused, nothing committed ---------------------
setup 7; seed_home; fresh_routes
printf 'token: ghp_%s\n' "$(printf 'Z%.0s' {1..36})" > "$HOME_DIR/notes.md"
out="$(run)"
check "$(jq -r .stage <<<"$out")" secrets "token shape: refused"
[[ "$(jq -r .error <<<"$out")" == *notes.md* ]] && ok || bad "token shape: names the file ($out)"
git -C "$HOME_DIR" rev-parse -q --verify HEAD >/dev/null && bad "token shape: a commit was made" || ok
check "$(git -C "$HOME_DIR" diff --cached --name-only | wc -l | tr -d ' ')" 0 "token shape: index reset"
check "$(pushed_files)" "" "token shape: nothing pushed"
no_writes "token shape"

setup 7b; seed_home; fresh_routes
printf 'key=%s\n' "$TOKEN" > "$HOME_DIR/settings.conf"
out="$(run)"
check "$(jq -r .stage <<<"$out")" secrets "token value in a file: refused"
[[ "$out" == *"$TOKEN"* ]] && bad "token value in a file: token in output" || ok
no_writes "token value in a file"

setup 7c; seed_home; fresh_routes
mkdir -p "$HOME_DIR/keys"; printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n' > "$HOME_DIR/keys/box"
out="$(run)"
check "$(jq -r .stage <<<"$out")" secrets "private key: refused"
no_writes "private key"

# ---- 8. origin already points elsewhere: left alone ---------------------------------
setup 8; seed_home; fresh_routes
git -C "$HOME_DIR" init -q && git -C "$HOME_DIR" remote add origin https://github.com/someone/else.git
out="$(run)"
check "$(jq -r .stage <<<"$out")" remote "other origin: refused"
check "$(git -C "$HOME_DIR" remote get-url origin)" https://github.com/someone/else.git "other origin: unchanged"
check "$(pushed_files)" "" "other origin: nothing pushed"
no_writes "other origin"

# ---- 9. an existing repo with history is pushed as is -------------------------------
setup 9; seed_home; fresh_routes
git -C "$HOME_DIR" init -q -b main
printf 'mine\n' > "$HOME_DIR/README.md"
git -C "$HOME_DIR" add README.md && git -C "$HOME_DIR" -c user.name=t -c user.email=t@t commit -q -m first
out="$(run)"
check "$(jq -r .status <<<"$out")" ok "existing history: status ($out)"
check "$(jq -r .commit <<<"$out")" existing "existing history: no new commit"
check "$(jq -r .git_init <<<"$out")" false "existing history: no git init"
check "$(pushed_files)" "README.md" "existing history: pushed as is"

# ---- 9b. a secret in an earlier commit refuses the push, even if the tip is clean
setup 9b; seed_home; fresh_routes
git -C "$HOME_DIR" init -q -b main
printf 'pat=%s\n' "$TOKEN" > "$HOME_DIR/old.conf"
git -C "$HOME_DIR" add old.conf && git -C "$HOME_DIR" -c user.name=t -c user.email=t@t commit -q -m leak
git -C "$HOME_DIR" rm -q old.conf && git -C "$HOME_DIR" -c user.name=t -c user.email=t@t commit -q -m cleanup
out="$(run)"
check "$(jq -r .stage <<<"$out")" secrets "secret in history: refused"
[[ "$out" == *"$TOKEN"* ]] && bad "secret in history: token in output" || ok
check "$(pushed_files)" "" "secret in history: nothing pushed"
no_writes "secret in history"

setup 9c; seed_home; fresh_routes
git -C "$HOME_DIR" init -q -b main
mkdir -p "$HOME_DIR/cfg"; printf 'x\n' > "$HOME_DIR/cfg/.env"
git -C "$HOME_DIR" add -f cfg/.env && git -C "$HOME_DIR" -c user.name=t -c user.email=t@t commit -q -m tracked-env
out="$(run)"
check "$(jq -r .stage <<<"$out")" secrets "tracked .env in history: refused"
[[ "$(jq -r .error <<<"$out")" == *cfg/.env* ]] && ok || bad "tracked .env: names the path ($out)"

# ---- 10. operator is the agent itself ------------------------------------------------
setup 10; seed_home; fresh_routes
out="$(run OPERATOR_GITHUB_LOGIN=AgentBot)"
check "$(jq -r .collaborator <<<"$out")" self "operator is agent: self"
grep -q 'collaborators' "$STATE/calls" && bad "operator is agent: collaborator API called" || ok

# ---- 11. bad inputs: refused before any API call ------------------------------------
setup 11; seed_home
out="$(run "OPERATOR_GITHUB_LOGIN=x;rm -rf /")"
check "$(jq -r .stage <<<"$out")" input "bad operator login: refused"
out="$(run AGENT_REPO_NAME=../escape)"
check "$(jq -r .stage <<<"$out")" input "bad repo name: refused"
check "$(calls | wc -l | tr -d ' ')" 0 "bad input: no API call"

# ---- 12. a rejected token ------------------------------------------------------------
setup 12; seed_home
route GET /user 401 '{"message":"Bad credentials"}'
out="$(run)"
check "$(jq -r .stage <<<"$out")" user "401: stage"
[[ "$(jq -r .error <<<"$out")" == *invalid* ]] && ok || bad "401: says the token is invalid ($out)"

# ---- 13. operator login is configurable ------------------------------------------------
setup 13; seed_home
route GET /user 200 '{"login":"agentbot","id":7}'
route GET /repos/agentbot/behalfbot-test 200 '{"private":true}'
route GET /repos/agentbot/behalfbot-test/invitations?per_page=100 200 '[]'
route PUT /repos/agentbot/behalfbot-test/collaborators/other-op 201 '{}'
out="$(run OPERATOR_GITHUB_LOGIN=other-op)"
check "$(jq -r .collaborator <<<"$out")" invited "custom operator: invited"
grep -qx 'PUT /repos/agentbot/behalfbot-test/collaborators/other-op' "$STATE/calls" && ok || bad "custom operator: PUT went to the configured login"

# ---- 14. the push credential helper hands git the token from the env -------------
eval "$(grep -E '^helper=' "$SUT")"
cred="$(printf 'protocol=https\nhost=github.com\n\n' \
    | env -i PATH="/usr/bin:/bin:$(dirname "$REAL_GIT")" HOME="$TMP" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
        PROVISION_GH_TOKEN=dummy-token-for-helper "$REAL_GIT" -c credential.helper= -c "credential.helper=$helper" credential fill 2>&1)"
grep -qx 'password=dummy-token-for-helper' <<<"$cred" && ok || bad "credential helper: password not returned ($cred)"
grep -qx 'username=x-access-token' <<<"$cred" && ok || bad "credential helper: username not returned"
[[ "$helper" == *dummy* ]] && bad "credential helper: value baked into the helper text" || ok

echo "test-provision-agent-repo: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
