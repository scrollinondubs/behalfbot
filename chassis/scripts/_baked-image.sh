#!/bin/bash
# _baked-image.sh - disk pre-flight and rollback-tag retention for installs that
# build their own image on top of the chassis base (baked layout).
#
# Sourced, never executed. Split out of baked-image-update.sh so the sizing and
# retention rules are testable against a stubbed `docker` and `df`
# (see test-baked-image-update.sh).
#
# Why this exists
# ===============
# 2026-12-01, a baked install on a 38 GB Hetzner disk shared with Postgres,
# Vaultwarden and SiYuan: the chassis update could not build the new image. A
# build-cache prune left 4.7 GB free; the new base is about 3.2 GB and the
# install's own layers (Chrome, poppler, gmail-mcp) another 2 GB. Every update
# had tagged the old image `<tag>-prev-<date>` and nothing ever removed one, so
# rollbacks and the bases under them piled up until the box could not update.
#
# The rules, decided once here:
#   - Refuse BEFORE building when the docker data root cannot hold the new base
#     plus the install's layers plus headroom. A build that dies at 100% disk
#     also takes Postgres down with it.
#   - Keep exactly ONE rollback tag. The base is re-pullable from ghcr by
#     version and the local layers rebuild in minutes, so older rollbacks are
#     not worth the disk.
#   - Never remove an image any container uses (running or stopped), and never
#     the newest rollback. Never `rmi -f`, never `image prune -a`.
#
# Bash 3.2 compatible (macOS /bin/bash): no mapfile, no associative arrays.
#
# The BAKED_* globals are read by the sourcing script.
# shellcheck disable=SC2034

# Size estimate knobs, all overridable from the environment.
BAKED_BASE_FALLBACK_GB="${BAKED_BASE_FALLBACK_GB:-6}"
BAKED_LOCAL_LAYERS_GB="${BAKED_LOCAL_LAYERS_GB:-2}"
# The build cache a `docker build` writes while it runs, on top of the image it
# produces. Measured on the live 2026-12-01 update: free space went from 11 GB
# to 346 MB during the build and `docker builder prune -af` gave back 7.8 GB.
BAKED_BUILD_CACHE_GB="${BAKED_BUILD_CACHE_GB:-8}"
BAKED_HEADROOM_GB="${BAKED_HEADROOM_GB:-2}"
# Registry manifests list COMPRESSED layer sizes. Unpacked, the chassis base is
# roughly 2.5-3x that, so scale up rather than under-reserve.
BAKED_DECOMPRESS_FACTOR="${BAKED_DECOMPRESS_FACTOR:-3}"

baked_log() { printf '[baked-image] %s\n' "$*"; }

baked_gb() {
    awk -v b="$1" 'BEGIN { printf "%.1f", b / 1073741824 }'
}

# Directory whose filesystem docker writes image layers to. Falls back to /
# when docker cannot say, or names a path this host cannot see (a VM-backed
# daemon such as Colima reports a path inside the VM).
baked_docker_root() {
    local root
    root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null | tr -d '[:space:]')
    if [[ -n "$root" && -d "$root" ]]; then
        printf '%s' "$root"
    else
        printf '/'
    fi
}

# Free / total bytes on the filesystem holding $1. Empty on failure.
baked_free_bytes() {
    df -Pk "$1" 2>/dev/null | awk 'NR==2 && $4 ~ /^[0-9]+$/ { printf "%.0f", $4 * 1024 }'
}

baked_total_bytes() {
    df -Pk "$1" 2>/dev/null | awk 'NR==2 && $2 ~ /^[0-9]+$/ { printf "%.0f", $2 * 1024 }'
}

# Image ref of the FINAL stage's FROM line in a Dockerfile. Empty when the ref
# is built from an ARG (cannot be resolved here) or names an earlier stage.
baked_base_ref() {
    local dockerfile="$1" ref stages
    [[ -f "$dockerfile" ]] || return 0
    ref=$(awk 'toupper($1) == "FROM" {
                  i = 2
                  while (i <= NF && $i ~ /^--/) i++
                  r = $i
              }
              END { print r }' "$dockerfile")
    stages=$(awk 'toupper($1) == "FROM" {
                      for (i = 2; i < NF; i++) if (toupper($i) == "AS") print $(i + 1)
                  }' "$dockerfile")
    if [[ -z "$ref" || "$ref" == *'$'* ]]; then
        return 0
    fi
    if [[ -n "$stages" ]] && printf '%s\n' "$stages" | grep -qxF "$ref"; then
        return 0
    fi
    printf '%s' "$ref"
}

# Repository part of an image ref: strip @digest, then a :tag that follows the
# last slash (a registry port such as host:5000/x is not a tag).
baked_repo_of() {
    local ref="${1%%@*}" last
    last="${ref##*/}"
    if [[ "$last" == *:* ]]; then
        ref="${ref%:*}"
    fi
    printf '%s' "$ref"
}

baked_tag_of() {
    local ref="${1%%@*}" last
    last="${ref##*/}"
    if [[ "$last" == *:* ]]; then
        printf '%s' "${last##*:}"
    else
        printf 'latest'
    fi
}

# Unpacked size estimate for a base ref, from the registry manifest. Empty when
# the registry cannot be asked (offline, auth, unknown ref).
baked_manifest_bytes() {
    local ref="$1" arch compressed
    [[ -n "$ref" ]] || return 0
    arch=$(docker info --format '{{.Architecture}}' 2>/dev/null | tr -d '[:space:]')
    case "$arch" in
        x86_64|amd64) arch=amd64 ;;
        aarch64|arm64) arch=arm64 ;;
        *) arch=amd64 ;;
    esac
    compressed=$(docker manifest inspect --verbose "$ref" 2>/dev/null | jq -r --arg arch "$arch" '
        (if type == "array"
            then (map(select(.Descriptor.platform.architecture == $arch)) | first)
            else . end)
        | (.SchemaV2Manifest.layers // .OCIManifest.layers // [])
        | map(.size) | add // empty' 2>/dev/null)
    if [[ "$compressed" =~ ^[0-9]+$ && "$compressed" -gt 0 ]]; then
        awk -v c="$compressed" -v f="$BAKED_DECOMPRESS_FACTOR" 'BEGIN { printf "%.0f", c * f }'
    fi
}

# Bytes the build needs free: base estimate + local layers + build cache +
# headroom.
# Sets BAKED_NEEDED_BYTES, BAKED_BASE_BYTES and BAKED_BASE_SOURCE ("manifest"
# or "fallback"). Call it directly, not in $(...), or the globals are lost.
BAKED_BASE_SOURCE=""
BAKED_BASE_BYTES=""
BAKED_NEEDED_BYTES=""
baked_needed_bytes() {
    local base_ref="$1" base
    base=$(baked_manifest_bytes "$base_ref")
    if [[ -n "$base" ]]; then
        BAKED_BASE_SOURCE="manifest"
    else
        base=$(awk -v g="$BAKED_BASE_FALLBACK_GB" 'BEGIN { printf "%.0f", g * 1073741824 }')
        BAKED_BASE_SOURCE="fallback"
    fi
    BAKED_BASE_BYTES="$base"
    BAKED_NEEDED_BYTES=$(awk -v b="$base" -v l="$BAKED_LOCAL_LAYERS_GB" \
        -v c="$BAKED_BUILD_CACHE_GB" -v h="$BAKED_HEADROOM_GB" \
        'BEGIN { printf "%.0f", b + (l + c + h) * 1073741824 }')
}

# Full image IDs every container on the host uses, running or stopped, one per
# line. A stopped container still pins its image (a channel session between
# restarts, a one-shot `run --rm` mid-flight).
baked_in_use_ids() {
    local ids
    ids=$(docker ps -aq 2>/dev/null)
    [[ -z "$ids" ]] && return 0
    # shellcheck disable=SC2086
    docker inspect --format '{{.Image}}' $ids 2>/dev/null | sort -u
}

baked_image_id() {
    docker image inspect --format '{{.Id}}' "$1" 2>/dev/null
}

baked_image_created() {
    docker image inspect --format '{{.Created}}' "$1" 2>/dev/null
}

# Rollback tags in a repo, newest image first, as "<created> <ref>" lines
# stripped to just "<ref>". Newest by the image's own build time: a rollback
# always points at an image built before the one that replaced it, and that
# holds whatever date format a hand-made tag used.
baked_prev_tags() {
    local repo="$1" ref
    docker image ls "$repo" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \
        | grep -- '-prev-' \
        | while IFS= read -r ref; do
            printf '%s %s\n' "$(baked_image_created "$ref")" "$ref"
          done \
        | sort -r \
        | awk '{ print $2 }'
}

baked_contains() {
    local needle="$1" haystack="$2"
    [[ -n "$needle" ]] && printf '%s\n' "$haystack" | grep -qxF -- "$needle"
}

# `docker rmi` of a tag, never -f. Prints what it did; DRY_RUN=1 only reports.
baked_rmi() {
    local ref="$1"
    if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
        baked_log "DRY-RUN: docker rmi $ref"
        return 0
    fi
    if docker rmi "$ref" >/dev/null 2>&1; then
        baked_log "removed $ref"
    else
        baked_log "WARN: could not remove $ref (left in place)"
    fi
}

# Remove every rollback tag in $1 except the newest, and except any whose image
# a container uses (a duplicate tag of the newest image is only untagged) or
# that is listed in $2 (newline-separated image IDs to
# protect, e.g. the image just built).
baked_prune_rollbacks() {
    local repo="$1" protect="${2:-}" in_use tags newest ref id
    in_use=$(baked_in_use_ids)
    tags=$(baked_prev_tags "$repo")
    newest=$(printf '%s\n' "$tags" | head -1)
    [[ -z "$newest" ]] && { baked_log "no rollback tags in $repo"; return 0; }
    baked_log "keeping newest rollback: $newest"
    printf '%s\n' "$tags" | tail -n +2 | while IFS= read -r ref; do
        [[ -z "$ref" ]] && continue
        id=$(baked_image_id "$ref")
        if baked_contains "$id" "$in_use"; then
            baked_log "keeping $ref: a container uses it"
            continue
        fi
        if baked_contains "$id" "$protect"; then
            baked_log "keeping $ref: protected image"
            continue
        fi
        # A second tag on the newest rollback's image only untags; the image
        # stays, held by the newest tag.
        baked_rmi "$ref"
    done
}

# 0 when image $1's layer list is a prefix of image $2's (i.e. $2 was built on
# top of $1).
baked_is_base_of() {
    local base_layers child_layers
    base_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$1" 2>/dev/null)
    child_layers=$(docker image inspect --format '{{json .RootFS.Layers}}' "$2" 2>/dev/null)
    [[ -n "$base_layers" && -n "$child_layers" ]] || return 1
    jq -en --argjson b "$base_layers" --argjson c "$child_layers" \
        '($b | length) > 0 and ($c[0:($b | length)] == $b)' >/dev/null 2>&1
}

# Remove images in the base repo that no container uses and that no kept image
# ($2: newline-separated refs or IDs) was built on. Then drop dangling layers.
baked_prune_bases() {
    local base_repo="$1" keep="$2" in_use ref id k used
    in_use=$(baked_in_use_ids)
    if [[ -n "$base_repo" ]]; then
        docker image ls "$base_repo" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \
            | grep -v ':<none>$' \
            | while IFS= read -r ref; do
                [[ -z "$ref" ]] && continue
                id=$(baked_image_id "$ref")
                if baked_contains "$id" "$in_use"; then
                    continue
                fi
                used=0
                while IFS= read -r k; do
                    [[ -z "$k" ]] && continue
                    if [[ "$(baked_image_id "$k")" == "$id" ]] || baked_is_base_of "$ref" "$k"; then
                        used=1
                        break
                    fi
                done <<< "$keep"
                if [[ $used -eq 1 ]]; then
                    baked_log "keeping base $ref: a kept image is built on it"
                else
                    baked_rmi "$ref"
                fi
              done
    fi
    if [[ "${DRY_RUN:-0}" -eq 1 ]]; then
        baked_log "DRY-RUN: docker image prune -f (dangling layers only)"
    else
        docker image prune -f >/dev/null 2>&1 || baked_log "WARN: docker image prune -f failed"
    fi
}
