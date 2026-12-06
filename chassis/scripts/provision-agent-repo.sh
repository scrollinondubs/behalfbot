#!/usr/bin/env bash
# provision-agent-repo.sh - give the install's agent its own private repo.
#
# Run once the agent's GitHub token (GITHUB_PAT, Vaultwarden item
# "Behalf.bot - GitHub PAT", hydrated into .env / .env.baked) is on the box.
# The installer runs it inside the chassis container, as the install user:
#
#   docker exec -e OPERATOR_GITHUB_LOGIN=<login> -e AGENT_REPO_NAME=<name> \
#     behalfbot /app/customer/state/chassis-root/scripts/provision-agent-repo.sh
#
# It
#   1. creates PRIVATE <agent-login>/<AGENT_REPO_NAME> under the agent's own
#      account (the login comes from the token),
#   2. adds OPERATOR_GITHUB_LOGIN (default jacketyjax) as a collaborator; on a
#      personal repo that is write (push) access, and GitHub sends an invite,
#   3. runs `git init` in CUSTOMER_HOME if it is not a repo yet, and adds the
#      ignore rules below to its .gitignore (appending, never replacing),
#   4. makes the initial commit if there is none, refusing if anything
#      secret-shaped is staged, and pushes it.
#
# Re-running is safe: an existing private repo, an existing collaborator or
# pending invite, an existing repo in CUSTOMER_HOME and an up-to-date remote are
# all fine. It refuses when the repo exists but is public, or when
# CUSTOMER_HOME's origin already points at a different repo (it may already be
# a per-customer repo).
#
# Output: one JSON line on stdout, always exit 0 so the caller reads it.
#   {"status":"skipped","reason":...}      no GITHUB_PAT on this box
#   {"status":"ok","repo":...,...}          done (fields at the end)
#   {"status":"error","stage":...,"error":...}
#
# The token goes to curl through a process-substitution header file and to
# git through a credential helper that reads it from this process's env, so it
# is never in argv (ps), the remote URL, .git/config or the output.
#
# Env: GITHUB_API_URL (default https://api.github.com) and GITHUB_GIT_URL
# (default https://github.com), for tests and GHES.

set -uo pipefail

HOME_DIR="${CUSTOMER_HOME:-${CHASSIS_HOME:-${HOME}/.behalfbot}}"
API="${GITHUB_API_URL:-https://api.github.com}"
GIT_BASE="${GITHUB_GIT_URL:-https://github.com}"
OPERATOR="${OPERATOR_GITHUB_LOGIN:-jacketyjax}"

emit_error() {
    jq -cn --arg stage "$1" --arg e "$2" '{status: "error", stage: $stage, error: $e}'
    exit 0
}

read_env_value() {
    grep -E "^(export[[:space:]]+)?$2=" "$1" 2>/dev/null | tail -1 \
        | sed -E "s/^(export[[:space:]]+)?$2=//; s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/"
}
setting() {
    local v="${!1:-}" f
    for f in "$HOME_DIR/.env.baked" "$HOME_DIR/.env"; do
        [[ -n "$v" ]] && break
        [[ -f "$f" ]] && v="$(read_env_value "$f" "$1")"
    done
    printf '%s' "$v"
}

LOGIN_RE='^[A-Za-z0-9]([A-Za-z0-9-]{0,38})$'
REPO_RE='^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$'

REPO_NAME="${AGENT_REPO_NAME:-}"
if [[ -z "$REPO_NAME" ]]; then
    inst="$(setting INSTANCE_NAME | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-' | sed -E 's/-+/-/g; s/^-//; s/-$//')"
    REPO_NAME="behalfbot-${inst:-install}"
fi
[[ "$REPO_NAME" =~ $REPO_RE ]] || emit_error input "AGENT_REPO_NAME is not a valid repo name"
[[ "$OPERATOR" =~ $LOGIN_RE ]] || emit_error input "OPERATOR_GITHUB_LOGIN is not a valid GitHub login"
[[ -d "$HOME_DIR" ]] || emit_error input "CUSTOMER_HOME $HOME_DIR does not exist"

TOK="$(setting GITHUB_PAT)"
if [[ -z "$TOK" ]]; then
    jq -cn '{status: "skipped", reason: "GITHUB_PAT not set on this box: add the agent GitHub token to the vault, re-hydrate, then run this again"}'
    exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BODY="$WORK/body"
CODE=""

# api METHOD PATH [JSON]. Sets CODE, leaves the body in $BODY.
api() {
    local data=()
    if [[ "$1" == PUT || "$1" == POST ]]; then data=(--data "${3:-}"); fi
    : > "$BODY"
    CODE=$(curl -sS --max-time 20 -o "$BODY" -w '%{http_code}' -X "$1" \
        -H @<(printf 'Authorization: Bearer %s\n' "$TOK") \
        -H 'Accept: application/vnd.github+json' \
        -H 'X-GitHub-Api-Version: 2022-11-28' \
        ${data[@]+"${data[@]}"} "$API$2" 2>/dev/null) || CODE="000"
}

# ---- 1. who the agent is ------------------------------------------------------
api GET /user
case "$CODE" in
    200) ;;
    401) emit_error user "github auth failed (401): GITHUB_PAT is invalid or expired" ;;
    000) emit_error user "github unreachable (network)" ;;
    *) emit_error user "GET /user returned HTTP $CODE" ;;
esac
AGENT="$(jq -r '.login // empty' "$BODY" 2>/dev/null)"
AGENT_ID="$(jq -r '.id // empty' "$BODY" 2>/dev/null)"
[[ "$AGENT" =~ $LOGIN_RE ]] || emit_error user "GET /user did not return a login"
[[ "$AGENT_ID" =~ ^[0-9]+$ ]] || AGENT_ID=""
FULL="$AGENT/$REPO_NAME"

# Order matters: GitHub reads, then every local check and the commit, and
# only then the GitHub writes. A local refusal leaves no repo or invite behind.

# ---- 2. does the repo exist (read only) ------------------------------------------
need_create=false
api GET "/repos/$FULL"
case "$CODE" in
    200)
        [[ "$(jq -r '.private' "$BODY" 2>/dev/null)" == "true" ]] \
            || emit_error repo "$FULL already exists and is not private; refusing to push the install into it"
        ;;
    404) need_create=true ;;
    000) emit_error repo "github unreachable (network)" ;;
    *) emit_error repo "GET /repos/$FULL returned HTTP $CODE" ;;
esac

# ---- 3. CUSTOMER_HOME as a repo -------------------------------------------------
cd "$HOME_DIR" || emit_error git "cannot cd to $HOME_DIR"
export GIT_TERMINAL_PROMPT=0
TARGET="$GIT_BASE/$FULL.git"
git_init=false
top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -n "$top" && "$(cd "$top" && pwd -P)" == "$(pwd -P)" ]]; then
    current="$(git remote get-url origin 2>/dev/null || true)"
    if [[ -n "$current" && "${current%.git}" != "${TARGET%.git}" ]]; then
        emit_error remote "origin already points at another repo; leaving it alone. Push to $TARGET by hand if that is intended."
    fi
else
    git init -q . || emit_error git "git init failed"
    git symbolic-ref HEAD refs/heads/main
    git_init=true
fi

# What never goes in the agent's repo: secrets, vault caches, the operator
# inbox, logs, runtime state, fetched plugins and data dumps. Appended to an
# existing .gitignore, never replacing it.
IGNORE_RULES=(
    '.env' '.env.*' '!.env.example' '.mcp.json' '.mcp.json.*' 'chassis-env.sh'
    '*.key' '*.pem' 'id_rsa*' 'id_ed25519*' 'secrets/' '.vaultwarden-token' 'vw-items.json'
    '.config/' '.local/' '.cache/' 'rbw/' '.claude/' '.ssh/' '.gnupg/'
    'inbox/' 'logs/' 'data/' 'state/' 'temp/' 'tmp/' 'briefings/' 'memory/' 'backups/'
    '*.db' '*.db-*' '*.sqlite' '*.sqlite3' '*.dump' '*.sql.gz' '*.tar.gz' '*.zip'
    '/chassis/' 'vendored-plugins/' 'scheduled-tasks/*.json' '*.state.json' '*.log' '.DS_Store'
)
touch .gitignore
missing=()
for r in "${IGNORE_RULES[@]}"; do
    grep -qxF -- "$r" .gitignore || missing+=("$r")
done
if [[ ${#missing[@]} -gt 0 ]]; then
    {
        [[ -s .gitignore && -n "$(tail -c1 .gitignore)" ]] && printf '\n'
        printf '# Added by provision-agent-repo.sh: secrets, vault caches, inbox, logs and data stay out.\n'
        printf '%s\n' "${missing[@]}"
    } >> .gitignore
fi

# Paths and contents that must never leave the box, whatever .gitignore says:
# a file tracked before its rule existed is not covered by the rule.
DENY_PATHS='(^|/)(\.env(\..*)?|\.mcp\.json.*|chassis-env\.sh|[^/]*\.(pem|key)|id_(rsa|ed25519)[^/]*|\.vaultwarden-token|vw-items\.json)$|(^|/)(secrets|inbox|\.ssh|\.gnupg|\.claude|rbw)/'
DENY_CONTENT='(^|[^A-Za-z0-9_-])(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-(proj-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----'

deny_names() { grep -E "$DENY_PATHS" | grep -vE '(^|/)\.env\.example$' || true; }

# The index about to become the first commit. Prints offending paths, returns
# 1 if any. The token reaches git grep through a pattern file, not argv.
scan_staged() {
    local hits
    hits="$(git diff --cached --name-only | deny_names)"
    hits+=$'\n'"$(git grep --cached -I -l -F -f <(printf '%s\n' "$TOK") 2>/dev/null || true)"
    hits+=$'\n'"$(git grep --cached -I -l -E -e "$DENY_CONTENT" 2>/dev/null || true)"
    hits="$(printf '%s\n' "$hits" | sed '/^$/d' | sort -u | head -20 | paste -sd ',' -)"
    [[ -z "$hits" ]] && return 0
    printf '%s' "$hits"
    return 1
}

# Every commit an existing history would push, not just the tip.
scan_history() {
    local hits
    hits="$(git log --format= --name-only HEAD | deny_names | sort -u | head -20 | paste -sd ',' -)"
    if grep -qF -f <(printf '%s\n' "$TOK") < <(git log -p --format= HEAD); then hits+="${hits:+,}(the token itself, in a diff)"; fi
    if grep -qE -e "$DENY_CONTENT" < <(git log -p --format= HEAD); then hits+="${hits:+,}(a token or private key shape, in a diff)"; fi
    [[ -z "$hits" ]] && return 0
    printf '%s' "$hits"
    return 1
}

if ! git rev-parse -q --verify HEAD >/dev/null; then
    [[ -n "$(git config user.email || true)" ]] || git config user.email "${AGENT_ID:+$AGENT_ID+}$AGENT@users.noreply.github.com"
    [[ -n "$(git config user.name || true)" ]] || git config user.name "$AGENT"
    git add -A >/dev/null 2>&1 || emit_error git "git add failed"
    if ! bad="$(scan_staged)"; then
        git reset -q
        emit_error secrets "refusing to commit: secret-shaped files or content staged in: $bad. Add them to .gitignore and run this again."
    fi
    git commit -q --allow-empty -m "Initial commit: Behalf.bot install workspace" || emit_error git "initial commit failed"
    commit=created
else
    if ! bad="$(scan_history)"; then
        emit_error secrets "refusing to push: the existing history has secret-shaped files or content: $bad"
    fi
    commit=existing
fi

# ---- 4. GitHub writes: the repo, then the operator as collaborator --------------
created=false
if [[ "$need_create" == true ]]; then
    payload="$(jq -cn --arg n "$REPO_NAME" '{name: $n, private: true, auto_init: false, has_wiki: false, description: "Behalf.bot install workspace (private)"}')"
    api POST /user/repos "$payload"
    case "$CODE" in
        201) created=true ;;
        401|403) emit_error repo "github refused to create $FULL (HTTP $CODE): the token needs the repo scope" ;;
        *) emit_error repo "creating $FULL returned HTTP $CODE" ;;
    esac
    [[ "$(jq -r '.private' "$BODY" 2>/dev/null)" == "true" ]] || emit_error repo "$FULL was created but is not private"
fi

op_lc="$(printf '%s' "$OPERATOR" | tr '[:upper:]' '[:lower:]')"
if [[ "$op_lc" == "$(printf '%s' "$AGENT" | tr '[:upper:]' '[:lower:]')" ]]; then
    collaborator=self
else
    api GET "/repos/$FULL/collaborators/$OPERATOR"
    case "$CODE" in
        204) collaborator=already ;;
        404)
            # A second PUT would send a second invite; a pending one is enough.
            api GET "/repos/$FULL/invitations?per_page=100"
            [[ "$CODE" == 200 ]] || emit_error collaborator "listing invitations on $FULL returned HTTP $CODE"
            if jq -e --arg op "$op_lc" 'any(.[]?; (.invitee.login // "" | ascii_downcase) == $op)' "$BODY" >/dev/null 2>&1; then
                collaborator=pending
            else
                api PUT "/repos/$FULL/collaborators/$OPERATOR" ''
                case "$CODE" in
                    201) collaborator=invited ;;
                    204) collaborator=already ;;
                    *) emit_error collaborator "adding $OPERATOR to $FULL returned HTTP $CODE" ;;
                esac
            fi
            ;;
        *) emit_error collaborator "checking $OPERATOR on $FULL returned HTTP $CODE" ;;
    esac
fi

# ---- 5. remote and push ---------------------------------------------------------
if [[ -z "$(git remote get-url origin 2>/dev/null || true)" ]]; then
    git remote add origin "$TARGET" || emit_error git "could not add origin"
fi

branch="$(git symbolic-ref --short HEAD 2>/dev/null || echo main)"
# shellcheck disable=SC2016  # the helper's own shell expands $PROVISION_GH_TOKEN, not this one
helper='!f() { test "$1" = get || exit 0; echo username=x-access-token; printf "password=%s\n" "$PROVISION_GH_TOKEN"; }; f'
if ! PROVISION_GH_TOKEN="$TOK" git -c credential.helper= -c "credential.helper=$helper" \
        push -q -u origin "$branch" >"$WORK/push.log" 2>&1; then
    tail_out="$(tail -3 "$WORK/push.log" | tr '\n' ' ')"
    tail_out="${tail_out//"$TOK"/[REDACTED]}"
    emit_error push "git push to $FULL failed (never forced): $tail_out"
fi
unset TOK


jq -cn --arg repo "$FULL" --arg url "${GIT_BASE%/}/$FULL" --argjson created "$created" \
    --arg collaborator "$collaborator" --arg operator "$OPERATOR" --argjson git_init "$git_init" \
    --arg commit "$commit" --arg branch "$branch" \
    '{status: "ok", repo: $repo, url: $url, created: $created, operator: $operator, collaborator: $collaborator,
      git_init: $git_init, commit: $commit, branch: $branch, pushed: true}'
