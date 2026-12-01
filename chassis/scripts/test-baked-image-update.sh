#!/usr/bin/env bash
# test-baked-image-update.sh - behavioural tests for baked-image-update.sh and
# _baked-image.sh.
#
# `docker`, `df` and compose are stubbed on PATH with a small file-backed image
# store, so no daemon is touched and nothing real is ever removed. The fixture
# is the 2026-12-01 install: a 38 GB disk with 4.7 GB free, a running image,
# two old rollback tags, an old base under the running image and an older base
# nothing uses.
#
# Scenarios:
#   1. 4.7 GB free, no manifest (6 GB fallback)  -> REFUSED, nothing tagged/built/removed
#   2. same, --prune-rollbacks, prune frees room -> builds, swaps, one rollback left
#   3. plenty of disk                            -> one rollback left, the running image
#                                                   (now the rollback) and its base kept,
#                                                   unreferenced base removed, the channel
#                                                   container's image kept, compose step ran
#   4. manifest present                          -> sized from the manifest, not the fallback
#   5. new container unhealthy                   -> rolled back, exit 1, nothing removed
#   6. compose up leaves the old image running   -> health gate fails, rolled back
#   7. --check                                   -> exit 0, nothing tagged or built
#   8. --dry-run                                 -> nothing mutated
#   9. build fails                               -> exit 1, image ref unchanged, nothing removed
#  10. a stopped container pins an old rollback  -> that rollback kept
#  11. --rollback                                -> newest rollback retagged and service recreated
#  12. check-disk-floor.sh on a 38 GB disk       -> warns, exit 1
#  13. check-disk-floor.sh on a formatted 80 GB  -> quiet, exit 0 (75 GiB reported)
#  14. new container still `starting` at timeout -> exit 3, left in place, nothing removed
#  15. run as root                               -> refused before any docker call
#  16. .git holds files of another user          -> refused with the chown fix
#  17. compose cannot see the chassis container  -> refused before tagging or building
#  18. --pull                                    -> git pull --ff-only in the clone, as this user
#
# Exit 0 all pass, 1 on failure, 2 on harness error.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPDATE="${SCRIPT_DIR}/baked-image-update.sh"

[[ -f "$UPDATE" ]] || { echo "test-baked-image-update: $UPDATE missing" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "test-baked-image-update: jq required" >&2; exit 2; }

fail=0
pass=0
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
STUB_BIN="$TMP/bin"
mkdir -p "$STUB_BIN"

# --- docker stub -------------------------------------------------------------
# Store layout under $S:
#   refs              "<ref> <id>" lines
#   img/<id>          line 1 created (RFC3339), line 2 RootFS layers JSON
#   ctr/<cid>         "<image id> <running true|false> <health> <name>"
#   calls             every mutating call, one per line
cat > "$STUB_BIN/docker" <<'STUB'
#!/usr/bin/env bash
S="${STUB_STATE:?}"
resolve() {
    local r="$1" id
    id=$(awk -v r="$r" '$1 == r { print $2 }' "$S/refs" | tail -1)
    if [[ -z "$id" && -f "$S/img/${r#sha256:}" ]]; then id="$r"; fi
    printf '%s' "$id"
}
img_field() { sed -n "${2}p" "$S/img/${1#sha256:}"; }
fmt_arg() { # value after --format / -f
    while [[ $# -gt 0 ]]; do
        case "$1" in --format|-f) printf '%s' "$2"; return ;; esac
        shift
    done
}
last_args() { # positional args after the --format value
    local out=() skip=0
    for a in "$@"; do
        if [[ $skip -eq 1 ]]; then skip=0; continue; fi
        case "$a" in --format|-f) skip=1 ;; -*) ;; *) out+=("$a") ;; esac
    done
    printf '%s\n' "${out[@]}"
}
cmd="$1"; shift
case "$cmd" in
    info)
        f=$(fmt_arg "$@")
        case "$f" in
            *DockerRootDir*) cat "$S/root" ;;
            *Architecture*) echo x86_64 ;;
        esac
        exit 0 ;;
    manifest)
        [[ -f "$S/manifest.json" ]] || exit 1
        cat "$S/manifest.json" ;;
    ps)
        for c in "$S"/ctr/*; do
            [[ -f "$c" ]] || continue
            read -r _ running _ _ < "$c"
            if [[ " $* " == *" -aq "* || "$running" == "true" ]]; then basename "$c"; fi
        done ;;
    inspect)
        f=$(fmt_arg "$@")
        rc=0
        while IFS= read -r c; do
            [[ -z "$c" ]] && continue
            if [[ ! -f "$S/ctr/$c" ]]; then rc=1; continue; fi
            read -r image running health name < "$S/ctr/$c"
            case "$f" in
                *State.Health*) echo "${image}|${running}|${health}" ;;
                *.Name*) echo "/$name" ;;
                *) echo "$image" ;;
            esac
        done < <(last_args "$@")
        exit $rc ;;
    image)
        sub="$1"; shift
        case "$sub" in
            inspect)
                f=$(fmt_arg "$@"); r=$(last_args "$@" | head -1); id=$(resolve "$r")
                [[ -n "$id" ]] || exit 1
                case "$f" in
                    *.Id*) echo "$id" ;;
                    *.Created*) img_field "$id" 1 ;;
                    *RootFS*) img_field "$id" 2 ;;
                esac ;;
            ls)
                repo=$(last_args "$@" | head -1)
                awk -v repo="$repo" '{ r = $1; sub(/:[^:\/]*$/, "", r); if (r == repo) print $1 }' "$S/refs" ;;
            prune)
                echo "image prune $*" >> "$S/calls" ;;
        esac ;;
    tag)
        id=$(resolve "$1"); [[ -n "$id" ]] || exit 1
        grep -v "^$2 " "$S/refs" > "$S/refs.tmp"; mv "$S/refs.tmp" "$S/refs"
        echo "$2 $id" >> "$S/refs"
        echo "tag $1 $2" >> "$S/calls" ;;
    rmi)
        echo "rmi $*" >> "$S/calls"
        id=$(resolve "$1"); [[ -n "$id" ]] || exit 1
        for c in "$S"/ctr/*; do
            [[ -f "$c" ]] || continue
            read -r image _ < "$c"
            if [[ "$image" == "$id" ]] && [[ $(awk -v i="$id" '$2 == i' "$S/refs" | wc -l) -le 1 ]]; then
                echo "conflict: image is being used" >&2; exit 1
            fi
        done
        grep -v "^$1 " "$S/refs" > "$S/refs.tmp"; mv "$S/refs.tmp" "$S/refs" ;;
    build)
        echo "build $*" >> "$S/calls"
        [[ -f "$S/build_fail" ]] && exit 1
        tag=""; while [[ $# -gt 0 ]]; do [[ "$1" == "-t" ]] && tag="$2"; shift; done
        grep -v "^$tag " "$S/refs" > "$S/refs.tmp"; mv "$S/refs.tmp" "$S/refs"
        echo "$tag sha256:new" >> "$S/refs" ;;
    builder)
        echo "builder $*" >> "$S/calls"
        [[ -f "$S/free_after_prune" ]] && cp "$S/free_after_prune" "$S/free_kb"
        exit 0 ;;
esac
exit 0
STUB
chmod +x "$STUB_BIN/docker"

cat > "$STUB_BIN/df" <<'STUB'
#!/usr/bin/env bash
S="${STUB_STATE:?}"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/sda1 $(cat "$S/total_kb") 0 $(cat "$S/free_kb") 88% /"
STUB
chmod +x "$STUB_BIN/df"

# Compose stub: the only verbs the script uses.
cat > "$STUB_BIN/compose" <<'STUB'
#!/usr/bin/env bash
S="${STUB_STATE:?}"
case "$1" in
    config) echo '{"services":{"chassis":{"image":"kit-chassis:chrome"}}}' ;;
    ps) cat "$S/chassis_ctr" ;;
    up)
        echo "compose $*" >> "$S/calls"
        c=$(cat "$S/chassis_ctr")
        read -r image running health name < "$S/ctr/$c"
        if [[ ! -f "$S/swap_noop" ]]; then
            image=$(awk '$1 == "kit-chassis:chrome" { print $2 }' "$S/refs" | tail -1)
            health=$(cat "$S/new_health" 2>/dev/null || echo healthy)
            [[ "$image" != "sha256:new" ]] && health=healthy
        fi
        echo "$image true $health $name" > "$S/ctr/$c" ;;
esac
STUB
chmod +x "$STUB_BIN/compose"

cat > "$STUB_BIN/id" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == "-u" && -n "${STUB_ROOT:-}" ]]; then echo 0; exit 0; fi
exec /usr/bin/id "$@"
STUB
chmod +x "$STUB_BIN/id"

cat > "$STUB_BIN/git" <<'STUB'
#!/usr/bin/env bash
echo "git $*" >> "${STUB_STATE:?}/calls"
STUB
chmod +x "$STUB_BIN/git"

GB_KB=1048576

new_fixture() {
    S="$TMP/s$RANDOM$RANDOM"
    mkdir -p "$S/img" "$S/ctr" "$S/dockerroot" "$S/ctx" "$S/clone/.git"
    echo "ref: refs/heads/main" > "$S/clone/.git/HEAD"
    : > "$S/calls"
    echo "$S/dockerroot" > "$S/root"
    echo "FROM ghcr.io/scrollinondubs/behalfbot:latest" > "$S/ctx/Dockerfile"
    echo "RUN apt-get install -y chromium poppler-utils" >> "$S/ctx/Dockerfile"
    echo $((38 * GB_KB)) > "$S/total_kb"
    awk -v g=4.7 -v k=$GB_KB 'BEGIN { printf "%d\n", g * k }' > "$S/free_kb"
    printf '2026-11-25T10:00:00Z\n["L1","L2","R1"]\n' > "$S/img/run"
    printf '2026-11-10T10:00:00Z\n["L0","X1"]\n'      > "$S/img/p1"
    printf '2026-11-18T10:00:00Z\n["L0","X2"]\n'      > "$S/img/p2"
    printf '2026-11-20T10:00:00Z\n["L1","L2"]\n'      > "$S/img/bold"
    printf '2026-10-01T10:00:00Z\n["L9"]\n'           > "$S/img/bolder"
    printf '2026-11-30T10:00:00Z\n["L1","L3"]\n'      > "$S/img/bnew"
    printf '2026-12-01T10:00:00Z\n["L1","L3","N1"]\n' > "$S/img/new"
    cat > "$S/refs" <<EOF
kit-chassis:chrome sha256:run
kit-chassis:chrome-prev-2026-11-10 sha256:p1
kit-chassis:chrome-prev-2026-11-18 sha256:p2
ghcr.io/scrollinondubs/behalfbot:sha-old sha256:bold
ghcr.io/scrollinondubs/behalfbot:sha-older sha256:bolder
ghcr.io/scrollinondubs/behalfbot:latest sha256:bnew
EOF
    echo "sha256:run true healthy behalfbot" > "$S/ctr/c1"
    echo "sha256:run true none kit-discord" > "$S/ctr/c2"
    echo c1 > "$S/chassis_ctr"
}

set_free_gb() { awk -v g="$1" -v k=$GB_KB 'BEGIN { printf "%d\n", g * k }' > "$S/${2:-free_kb}"; }

OUT=""
RC=0
run_update() {
    OUT=$(PATH="$STUB_BIN:$PATH" STUB_STATE="$S" BAKED_COMPOSE="bash $STUB_BIN/compose" \
        BAKED_CHASSIS_CLONE="$S/clone" BAKED_POLL_INTERVAL=0 \
        "$BASH" "$UPDATE" --context "$S/ctx" --health-timeout 3 "$@" 2>&1)
    RC=$?
}

ok() { pass=$((pass + 1)); }
bad() { echo "FAIL [$1] $2"; echo "-- output --"; echo "$OUT"; echo "-- calls --"; cat "$S/calls"; fail=$((fail + 1)); }
expect_rc() { [[ "$RC" == "$2" ]] && ok || bad "$1" "exit $RC, expected $2"; }
expect_out() { grep -qF -- "$2" <<<"$OUT" && ok || bad "$1" "output lacks: $2"; }
expect_call() { grep -qF -- "$2" "$S/calls" && ok || bad "$1" "no call: $2"; }
expect_no_call() { grep -qF -- "$2" "$S/calls" && bad "$1" "unexpected call: $2" || ok; }
has_ref() { awk -v r="$1" '$1 == r { f = 1 } END { exit !f }' "$S/refs"; }
expect_ref() { has_ref "$2" && ok || bad "$1" "ref missing: $2"; }
expect_no_ref() { has_ref "$2" && bad "$1" "ref still present: $2" || ok; }
prev_count() { grep -c -- '-prev-' "$S/refs"; }

# 1. The 2026-12-01 install: refuse before touching anything.
new_fixture
run_update
expect_rc s1 1
expect_out s1 "REFUSED: not enough free disk"
expect_out s1 "--prune-rollbacks"
expect_out s1 "from fallback"
expect_out s1 "build cache 8 GB"
expect_no_call s1 "tag "
expect_no_call s1 "build "
expect_no_call s1 "rmi "
[[ ! -s "$S/calls" ]] && ok || bad s1 "refusal made calls"

# 2. --prune-rollbacks clears room, then the update goes through.
new_fixture
set_free_gb 20 free_after_prune
run_update --prune-rollbacks
expect_rc s2 0
expect_call s2 "rmi kit-chassis:chrome-prev-2026-11-10"
expect_call s2 "rmi kit-chassis:chrome-prev-2026-11-18"
expect_call s2 "build --pull -t kit-chassis:chrome"
expect_call s2 "compose up -d --no-deps chassis"
[[ "$(prev_count)" == "1" ]] && ok || bad s2 "expected exactly one rollback tag, have $(prev_count)"
# rollback tag must precede the prune, so the kept rollback is the running image
first_tag=$(grep -n '^tag ' "$S/calls" | head -1 | cut -d: -f1)
first_rmi=$(grep -n '^rmi ' "$S/calls" | head -1 | cut -d: -f1)
[[ -n "$first_tag" && -n "$first_rmi" && $first_tag -lt $first_rmi ]] && ok || bad s2 "rollback was not tagged before pruning"

# 3. Plenty of disk: the normal path and its retention.
new_fixture
set_free_gb 30
run_update
expect_rc s3 0
expect_call s3 "compose up -d --no-deps chassis"
expect_out s3 "Update complete"
grep -A1 '^build ' "$S/calls" | grep -q '^builder prune -af' && ok || bad s3 "build cache not pruned right after the build"
[[ "$(prev_count)" == "1" ]] && ok || bad s3 "expected exactly one rollback tag, have $(prev_count)"
prev_id=$(awk '/-prev-/ { print $2 }' "$S/refs")
[[ "$prev_id" == "sha256:run" ]] && ok || bad s3 "kept rollback is $prev_id, expected the previously running image"
expect_ref s3 "kit-chassis:chrome"
expect_no_ref s3 "kit-chassis:chrome-prev-2026-11-10"
expect_no_ref s3 "ghcr.io/scrollinondubs/behalfbot:sha-older"
expect_ref s3 "ghcr.io/scrollinondubs/behalfbot:sha-old"
expect_ref s3 "ghcr.io/scrollinondubs/behalfbot:latest"
read -r c1img _ < "$S/ctr/c1"
[[ "$c1img" == "sha256:new" ]] && ok || bad s3 "chassis container runs $c1img, not the new image"
expect_out s3 "still on the previous image: kit-discord"
expect_no_call s3 "rmi -f"
expect_call s3 "image prune -f"
grep -q "image prune -a" "$S/calls" && bad s3 "image prune -a used" || ok

# 4. Manifest sizing: 1 GB compressed x3 + 2 layers + 8 build cache + 2 headroom
#    = 15 GB fits in 16 GB; the 6 GB fallback (18 GB) would not.
new_fixture
set_free_gb 16
cat > "$S/manifest.json" <<'EOF'
[{"Descriptor":{"platform":{"architecture":"amd64"}},"SchemaV2Manifest":{"layers":[{"size":536870912},{"size":536870912}]}},
 {"Descriptor":{"platform":{"architecture":"arm64"}},"SchemaV2Manifest":{"layers":[{"size":9999999999}]}}]
EOF
run_update --check
expect_rc s4 0
expect_out s4 "from manifest"
expect_out s4 "need 15.0 GB"

# 5. Unhealthy new container: roll back, remove nothing.
new_fixture
set_free_gb 30
echo unhealthy > "$S/new_health"
run_update
expect_rc s5 1
expect_out s5 "reports unhealthy"
expect_out s5 "Rolling back"
expect_no_call s5 "rmi "
read -r c1img _ < "$S/ctr/c1"
[[ "$c1img" == "sha256:run" ]] && ok || bad s5 "after rollback the container runs $c1img"
[[ "$(awk '$1 == "kit-chassis:chrome" { print $2 }' "$S/refs")" == "sha256:run" ]] && ok || bad s5 "image tag not restored"

# 6. compose up that never moves the container: the gate must notice.
new_fixture
set_free_gb 30
touch "$S/swap_noop"
run_update
expect_rc s6 1
expect_out s6 "still runs sha256:run"
expect_no_call s6 "rmi "

# 7. --check only.
new_fixture
set_free_gb 30
run_update --check
expect_rc s7 0
expect_out s7 "Pre-flight passed"
[[ ! -s "$S/calls" ]] && ok || bad s7 "--check made calls"

# 8. --dry-run, even with --prune-rollbacks on a short disk.
new_fixture
run_update --dry-run --prune-rollbacks
expect_rc s8 0
expect_out s8 "DRY-RUN complete"
[[ ! -s "$S/calls" ]] && ok || bad s8 "--dry-run made calls"
[[ "$(prev_count)" == "2" ]] && ok || bad s8 "--dry-run changed rollback tags"

# 9. Build failure.
new_fixture
set_free_gb 30
touch "$S/build_fail"
run_update
expect_rc s9 1
expect_out s9 "build failed"
grep -A1 '^build ' "$S/calls" | grep -q '^builder prune -af' && ok || bad s9 "build cache not pruned after the failed build"
expect_no_call s9 "rmi "
expect_no_call s9 "compose up"
[[ "$(awk '$1 == "kit-chassis:chrome" { print $2 }' "$S/refs")" == "sha256:run" ]] && ok || bad s9 "image tag moved on a failed build"

# 10. A stopped container still on an old rollback pins it.
new_fixture
set_free_gb 30
echo "sha256:p1 false none old-oneshot" > "$S/ctr/c3"
run_update
expect_rc s10 0
expect_ref s10 "kit-chassis:chrome-prev-2026-11-10"
expect_no_ref s10 "kit-chassis:chrome-prev-2026-11-18"

# 11. --rollback.
new_fixture
set_free_gb 30
run_update
expect_rc s11-setup 0
OUT=$(PATH="$STUB_BIN:$PATH" STUB_STATE="$S" BAKED_COMPOSE="bash $STUB_BIN/compose" \
    BAKED_CHASSIS_CLONE="$S/clone" "$BASH" "$UPDATE" --rollback 2>&1); RC=$?
expect_rc s11 0
read -r c1img _ < "$S/ctr/c1"
[[ "$c1img" == "sha256:run" ]] && ok || bad s11 "rollback left the container on $c1img"

# 12-13. The 80 GB sizing floor.
FLOOR="${SCRIPT_DIR}/check-disk-floor.sh"
new_fixture
OUT=$(PATH="$STUB_BIN:$PATH" STUB_STATE="$S" "$BASH" "$FLOOR" 2>&1); RC=$?
expect_rc s12 1
expect_out s12 "under the 80 GB floor"
expect_out s12 "40 GB is too small"
echo $((75 * GB_KB)) > "$S/total_kb"
OUT=$(PATH="$STUB_BIN:$PATH" STUB_STATE="$S" "$BASH" "$FLOOR" 2>&1); RC=$?
expect_rc s13 0
grep -q WARN <<<"$OUT" && bad s13 "warned on a formatted 80 GB disk" || ok

# 14. Still `starting` when the timeout runs out: not a failure, not a success.
new_fixture
set_free_gb 30
echo starting > "$S/new_health"
run_update
expect_rc s14 3
expect_out s14 "still 'starting'"
expect_no_call s14 "rmi "
read -r c1img _ < "$S/ctr/c1"
[[ "$c1img" == "sha256:new" ]] && ok || bad s14 "a starting container was rolled back"

# 15. Root.
new_fixture
set_free_gb 30
OUT=$(PATH="$STUB_BIN:$PATH" STUB_STATE="$S" STUB_ROOT=1 BAKED_COMPOSE="bash $STUB_BIN/compose" \
    BAKED_CHASSIS_CLONE="$S/clone" "$BASH" "$UPDATE" --context "$S/ctx" 2>&1); RC=$?
expect_rc s15 1
expect_out s15 "do not run this as root"
[[ ! -s "$S/calls" ]] && ok || bad s15 "root run made calls"

# 16. Foreign-owned .git (seen as foreign by naming another install user).
new_fixture
set_free_gb 30
OUT=$(PATH="$STUB_BIN:$PATH" STUB_STATE="$S" BAKED_INSTALL_USER=nobody BAKED_COMPOSE="bash $STUB_BIN/compose" \
    BAKED_CHASSIS_CLONE="$S/clone" "$BASH" "$UPDATE" --pull --context "$S/ctx" 2>&1); RC=$?
expect_rc s16 1
expect_out s16 "chown -R nobody:nobody $S/clone/.git"
[[ ! -s "$S/calls" ]] && ok || bad s16 "ownership refusal still ran git or docker"

# 17. Compose cannot see the container.
new_fixture
set_free_gb 30
: > "$S/chassis_ctr"
run_update
expect_rc s17 1
expect_out s17 "finds no container"
[[ ! -s "$S/calls" ]] && ok || bad s17 "tagged or built without a container to swap"

# 18. --pull.
new_fixture
set_free_gb 30
run_update --pull
expect_rc s18 0
expect_call s18 "git -C $S/clone pull --ff-only"
first_git=$(grep -n '^git ' "$S/calls" | head -1 | cut -d: -f1)
first_build=$(grep -n '^build ' "$S/calls" | head -1 | cut -d: -f1)
[[ -n "$first_git" && -n "$first_build" && $first_git -lt $first_build ]] && ok || bad s18 "pull did not run before the build"

echo "test-baked-image-update: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
