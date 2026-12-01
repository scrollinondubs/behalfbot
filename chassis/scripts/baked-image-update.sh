#!/bin/bash
# baked-image-update.sh - rebuild and swap the image of a baked install.
#
# A baked install runs its own image, built FROM the chassis base
# (ghcr.io/scrollinondubs/behalfbot) plus the install's layers (a browser,
# poppler, extra MCP servers). The runtime code is the image's /app/chassis, so
# pulling the chassis clone changes nothing until that image is rebuilt and the
# chassis container is recreated on it. This script is that procedure, with the
# disk guard and rollback retention the hand-run version lacked
# (docs/containerization.md, "Updating a baked install").
#
# Run on the HOST, as the install user (the same user the compose stack and the
# channel timers run as), never as root:
#
#   bash ~/behalfbot/chassis/scripts/baked-image-update.sh --pull --context ~/<install>-image
#
# Steps:
#   0. Refuse as root. Check every file in the chassis clone's .git belongs to
#      the install user (a root `git fetch` once left 92 root-owned files there
#      and broke the next fetch). With --pull, fast-forward the clone.
#   1. Check compose can see the chassis container, BEFORE anything changes.
#   2. Pre-flight: refuse unless docker's data root has room for the new base,
#      the install's layers, the build cache the build creates, and headroom
#      (numbers in _baked-image.sh).
#   3. Tag the image the chassis container runs now as <tag>-prev-<UTC stamp>.
#   4. docker build --pull -t <image> <context>, then prune the build cache at
#      once, whether the build worked or not: on a 38 GB box the build alone
#      took free space from 11 GB to 346 MB, and the prune gave back 7.8 GB.
#   5. compose up -d --no-deps <service>, so the dispatcher container moves to
#      the new image (the step the hand-run procedure kept missing).
#   6. Health gate: the container runs the NEW image ID and reports healthy.
#      Wrong image, not running or unhealthy: retag the rollback, bring the old
#      image back. Still `starting` at the timeout: leave it, skip retention.
#   7. Retention: keep the newest rollback, remove older <repo>:*-prev-* tags,
#      unreferenced old bases and dangling layers.
#
# Usage:
#   baked-image-update.sh --context DIR [options]
#   baked-image-update.sh --rollback [--image REF] [--service NAME]
#
#   --context DIR        build context holding the install's Dockerfile
#                        (or BAKED_IMAGE_CONTEXT)
#   --pull               fast-forward the chassis clone first (git pull --ff-only)
#   --image REF          the image the service runs. Default: read from the
#                        merged compose config (services.<service>.image)
#   --service NAME       compose service to swap. Default: chassis
#   --compose-cmd CMD    how to run compose for this install. Default:
#                        "bash <clone>/chassis/scripts/compose.sh". An install
#                        that drives its stack another way passes its own, e.g.
#                        "docker compose -p behalfbot -f ~/stack/docker-compose.yml"
#   --prune-rollbacks    before the pre-flight, keep only the running image as
#                        the rollback and clear older rollbacks, unreferenced
#                        bases and build cache. With --check: prune, then check.
#   --check              run the checks and pre-flight only, then exit
#   --dry-run            print the plan; change nothing
#   --rollback           retag the newest rollback as the image and recreate the
#                        service on it
#   --base-repo REPO     repo whose unreferenced images retention may remove.
#                        Default: the repo of the Dockerfile's final FROM
#   --health-timeout S   seconds to wait for the new container to report
#                        healthy (default 480; the image healthcheck runs every
#                        2m with 3 retries)
#
# Exit codes:
#   0 - updated (or check passed, dry-run printed, rollback applied)
#   1 - refused or failed (root, .git ownership, compose, disk, build, or a
#       failed health gate, after which the old image was restored)
#   2 - bad usage
#   3 - swapped, but the container was still `starting` at the timeout. The new
#       image stays up, no rollback tags were removed. Re-check its health.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=chassis/scripts/_baked-image.sh
source "${SCRIPT_DIR}/_baked-image.sh"

CLONE="${BAKED_CHASSIS_CLONE:-$(cd "${SCRIPT_DIR}/../.." && pwd)}"
CONTEXT="${BAKED_IMAGE_CONTEXT:-}"
IMAGE=""
SERVICE="chassis"
BASE_REPO=""
PULL=0
PRUNE_ROLLBACKS=0
CHECK_ONLY=0
DRY_RUN=0
ROLLBACK=0
HEALTH_TIMEOUT=480
# Seconds between health polls. Tests set 0.
BAKED_POLL_INTERVAL="${BAKED_POLL_INTERVAL:-5}"
COMPOSE="${BAKED_COMPOSE:-bash ${CLONE}/chassis/scripts/compose.sh}"

usage() {
    awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0" >&2
    exit 2
}

need_arg() { [[ $# -ge 2 && -n "$2" ]] || { echo "$1 needs a value" >&2; usage; }; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --context) need_arg "$@"; CONTEXT="$2"; shift 2 ;;
        --image) need_arg "$@"; IMAGE="$2"; shift 2 ;;
        --service) need_arg "$@"; SERVICE="$2"; shift 2 ;;
        --compose-cmd) need_arg "$@"; COMPOSE="$2"; shift 2 ;;
        --base-repo) need_arg "$@"; BASE_REPO="$2"; shift 2 ;;
        --health-timeout) need_arg "$@"; HEALTH_TIMEOUT="$2"; shift 2 ;;
        --pull) PULL=1; shift ;;
        --prune-rollbacks) PRUNE_ROLLBACKS=1; shift ;;
        --check) CHECK_ONLY=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        --rollback) ROLLBACK=1; shift ;;
        -h|--help) usage ;;
        *) echo "unknown flag: $1" >&2; usage ;;
    esac
done
export DRY_RUN

log() { baked_log "$*"; }
die() { printf '[baked-image] FATAL: %s\n' "$*" >&2; exit 1; }

run() {
    if [[ $DRY_RUN -eq 1 ]]; then
        log "DRY-RUN: $*"
        return 0
    fi
    log "+ $*"
    eval "$*"
}

compose() { eval "$COMPOSE $*"; }

# --- Step 0: who is running this, and can they touch the clone ---------------
INSTALL_USER="${BAKED_INSTALL_USER:-$(id -un)}"
if [[ "$(id -u)" == "0" ]]; then
    die "do not run this as root. Run it as the install user (su - <user> -c '...'): root-owned files in the chassis clone's .git and in the image context break the next update."
fi
if [[ -e "$CLONE/.git" ]]; then
    foreign=$(find "$CLONE/.git" ! -user "$INSTALL_USER" 2>/dev/null | head -5)
    if [[ -n "$foreign" ]]; then
        cat >&2 <<EOF
[baked-image] FATAL: files in $CLONE/.git are not owned by $INSTALL_USER, so git
[baked-image] FATAL: cannot fetch as this user. First few:
$(printf '%s\n' "$foreign" | sed 's/^/[baked-image]   /')
[baked-image] Usually a fetch run as root. Fix, as root, then re-run as $INSTALL_USER:
[baked-image]   chown -R $INSTALL_USER:$INSTALL_USER $CLONE/.git
[baked-image] From then on run git in the clone only as $INSTALL_USER.
EOF
        exit 1
    fi
fi
if [[ $PULL -eq 1 ]]; then
    run "git -C '$CLONE' pull --ff-only" || die "git pull --ff-only failed in $CLONE; resolve it (local edits to tracked files?) and re-run"
fi

command -v docker >/dev/null 2>&1 || die "docker not found on PATH"
docker info >/dev/null 2>&1 || die "cannot reach the docker daemon as $INSTALL_USER"

# --- Step 1: compose must see the stack before anything changes --------------
if [[ -z "$IMAGE" ]]; then
    IMAGE=$(compose "config --format json" 2>/dev/null \
        | jq -r --arg s "$SERVICE" '.services[$s].image // empty' 2>/dev/null)
    [[ -n "$IMAGE" ]] || die "could not read services.${SERVICE}.image through '$COMPOSE config'; pass --image, or --compose-cmd if this install drives compose another way"
fi
IMAGE_REPO=$(baked_repo_of "$IMAGE")
IMAGE_TAG=$(baked_tag_of "$IMAGE")
log "Image: $IMAGE (service: $SERVICE)"

service_container() {
    compose "ps -q $SERVICE" 2>/dev/null | head -1
}

CONTAINER=$(service_container)
if [[ -z "$CONTAINER" && $ROLLBACK -eq 0 ]]; then
    die "'$COMPOSE ps -q $SERVICE' finds no container, so the swap step could not move one either. Fix the compose command (--compose-cmd) before building."
fi

# Bring the service back on the newest rollback tag.
restore_rollback() {
    local prev
    prev=$(baked_prev_tags "$IMAGE_REPO" | head -1)
    if [[ -z "$prev" ]]; then
        log "FAIL: no ${IMAGE_REPO}:*-prev-* tag to roll back to."
        log "FAIL: rebuild on a pinned base instead (docs/containerization.md, rolling back)."
        return 1
    fi
    log "Rolling back: $prev -> $IMAGE"
    run "docker tag '$prev' '$IMAGE'" || return 1
    run "compose 'up -d --no-deps $SERVICE'" || return 1
    return 0
}

if [[ $ROLLBACK -eq 1 ]]; then
    restore_rollback || die "rollback failed"
    log "Rollback applied. Restart any other container on $IMAGE (the channel session) the same way you do after an update."
    exit 0
fi

[[ -n "$CONTEXT" ]] || { echo "--context is required" >&2; usage; }
[[ -f "$CONTEXT/Dockerfile" ]] || die "no Dockerfile in build context $CONTEXT"

BASE_REF=$(baked_base_ref "$CONTEXT/Dockerfile")
if [[ -z "$BASE_REPO" && -n "$BASE_REF" ]]; then
    BASE_REPO=$(baked_repo_of "$BASE_REF")
fi
log "Base: ${BASE_REF:-<unresolved: FROM uses an ARG or a stage>}"

RUNNING_ID=$(docker inspect --format '{{.Image}}' "$CONTAINER" 2>/dev/null)
[[ -n "$RUNNING_ID" ]] || RUNNING_ID=$(baked_image_id "$IMAGE")
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NEW_PREV="${IMAGE_REPO}:${IMAGE_TAG}-prev-${STAMP}"
TAGGED=0

tag_rollback() {
    [[ $TAGGED -eq 1 ]] && return 0
    if [[ -z "$RUNNING_ID" ]]; then
        log "WARN: no current image found for $IMAGE; there will be no rollback tag"
        return 0
    fi
    run "docker tag '$RUNNING_ID' '$NEW_PREV'" || die "could not tag the rollback image"
    TAGGED=1
}

prune_build_cache() {
    run "docker builder prune -af >/dev/null" \
        || log "WARN: docker builder prune failed. The build cache is still on disk; run 'docker builder prune -af' by hand before anything else."
}

# --- Step 2: optional prune, then the disk pre-flight -------------------------
if [[ $PRUNE_ROLLBACKS -eq 1 ]]; then
    log "--prune-rollbacks: keeping the running image as the only rollback"
    tag_rollback
    baked_prune_rollbacks "$IMAGE_REPO" "$RUNNING_ID"
    baked_prune_bases "$BASE_REPO" "$(printf '%s\n%s\n' "$RUNNING_ID" "$NEW_PREV")"
    prune_build_cache
fi

DOCKER_ROOT=$(baked_docker_root)
baked_needed_bytes "$BASE_REF"
NEEDED="$BAKED_NEEDED_BYTES"
FREE=$(baked_free_bytes "$DOCKER_ROOT")
if [[ -z "$FREE" ]]; then
    log "WARN: could not read free space on $DOCKER_ROOT; not gating"
else
    log "Disk: $(baked_gb "$FREE") GB free on $DOCKER_ROOT, need $(baked_gb "$NEEDED") GB" \
        "(base $(baked_gb "$BAKED_BASE_BYTES") GB from $BAKED_BASE_SOURCE + layers ${BAKED_LOCAL_LAYERS_GB} GB" \
        "+ build cache ${BAKED_BUILD_CACHE_GB} GB + headroom ${BAKED_HEADROOM_GB} GB)"
    if [[ "$FREE" -lt "$NEEDED" ]]; then
        if [[ $DRY_RUN -eq 1 && $PRUNE_ROLLBACKS -eq 1 ]]; then
            log "DRY-RUN: the prune above would run first; re-check the real numbers without --dry-run"
        elif [[ $PRUNE_ROLLBACKS -eq 1 ]]; then
            die "still not enough free disk after pruning rollbacks and build cache. The disk is too small for a baked install (80 GB floor, docs/installer-homework.md, Machine)."
        else
            reclaimable=$(baked_prev_tags "$IMAGE_REPO" | tr '\n' ' ')
            cat >&2 <<EOF
[baked-image] REFUSED: not enough free disk to build the new image safely.
[baked-image]   A build that fills the disk also stops Postgres, Vaultwarden and
[baked-image]   anything else sharing it.
[baked-image]   Rollback tags on this host: ${reclaimable:-none}
[baked-image] Re-run with --prune-rollbacks to keep only the image running now as
[baked-image] the rollback and clear older ones, unreferenced bases and build cache.
[baked-image] If that is still not enough, the disk is below the 80 GB floor for
[baked-image] baked installs: grow it (docs/installer-homework.md, Machine).
EOF
            exit 1
        fi
    fi
fi
log "Pre-flight passed"
[[ $CHECK_ONLY -eq 1 ]] && exit 0

# --- Step 3: rollback tag -------------------------------------------------------
tag_rollback

# --- Step 4: build, then drop the build cache at once ---------------------------
if ! run "docker build --pull -t '$IMAGE' '$CONTEXT'"; then
    prune_build_cache
    die "build failed; $IMAGE is unchanged"
fi
prune_build_cache

if [[ $DRY_RUN -eq 1 ]]; then
    run "compose 'up -d --no-deps $SERVICE'"
    log "DRY-RUN: then wait up to ${HEALTH_TIMEOUT}s for the $SERVICE container to run the new image and report healthy"
    log "DRY-RUN: then keep $NEW_PREV, remove older ${IMAGE_REPO}:*-prev-* tags and unreferenced ${BASE_REPO:-base} images"
    log "DRY-RUN complete: nothing was changed."
    exit 0
fi

NEW_ID=$(baked_image_id "$IMAGE")
[[ -n "$NEW_ID" ]] || die "build reported success but $IMAGE does not resolve"
if [[ "$NEW_ID" == "$RUNNING_ID" ]]; then
    log "Build produced the image already running ($NEW_ID); nothing to swap."
fi

# --- Step 5: swap the dispatcher container onto the new image ---------------------
run "compose 'up -d --no-deps $SERVICE'" || {
    log "FAIL: compose up failed"
    restore_rollback
    die "swap failed; rolled back to the previous image"
}

# --- Step 6: health gate ---------------------------------------------------------
verdict="timeout"
last=""
step=$BAKED_POLL_INTERVAL
[[ "$step" -gt 0 ]] 2>/dev/null || step=1
polls=$(( HEALTH_TIMEOUT / step ))
[[ $polls -ge 1 ]] || polls=1
poll=0
while :; do
    c=$(service_container)
    health=""
    if [[ -z "$c" ]]; then
        last="no $SERVICE container running"
    else
        state=$(docker inspect --format '{{.Image}}|{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$c" 2>/dev/null)
        img="${state%%|*}"; rest="${state#*|}"
        running="${rest%%|*}"; health="${rest#*|}"
        if [[ "$img" != "$NEW_ID" ]]; then
            last="container $c still runs $img, not the new $NEW_ID"
        elif [[ "$running" != "true" ]]; then
            last="container $c is not running"
        elif [[ "$health" == "healthy" || "$health" == "none" ]]; then
            verdict="healthy"
            break
        elif [[ "$health" == "unhealthy" ]]; then
            last="container $c reports unhealthy"
            verdict="failed"
            break
        else
            last="container $c health: $health"
        fi
    fi
    poll=$((poll + 1))
    [[ $poll -ge $polls ]] && break
    sleep "$BAKED_POLL_INTERVAL"
done

# Only a container on the new image that is up and still inside its first
# healthchecks earns the benefit of the doubt.
if [[ "$verdict" == "timeout" && "$health" == "starting" && "$img" == "$NEW_ID" && "$running" == "true" ]]; then
    log "WARN: container $c runs $NEW_ID but was still 'starting' after ${HEALTH_TIMEOUT}s."
    log "WARN: left in place; no rollback tags were removed. Check it with"
    log "WARN:   docker inspect --format '{{.State.Health.Status}}' $c"
    log "WARN: and run '$0 --rollback' if it turns unhealthy."
    exit 3
fi
if [[ "$verdict" != "healthy" ]]; then
    log "FAIL: health gate - $last"
    restore_rollback
    die "update failed; rolled back to the previous image. No rollback tags were removed."
fi
log "Container $c runs $NEW_ID and is ${health}"

# --- Step 7: retention -------------------------------------------------------------
KEEP=$(printf '%s\n%s\n' "$NEW_ID" "$NEW_PREV")
baked_prune_rollbacks "$IMAGE_REPO" "$NEW_ID"
baked_prune_bases "$BASE_REPO" "$KEEP"

stale=""
for id in $(docker ps -q 2>/dev/null); do
    cimg=$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null)
    if [[ -n "$RUNNING_ID" && "$cimg" == "$RUNNING_ID" ]]; then
        stale="$stale $(docker inspect --format '{{.Name}}' "$id" 2>/dev/null | sed 's#^/##')"
    fi
done
if [[ -n "$stale" ]]; then
    log "NOTE: still on the previous image:${stale}. Restart them (e.g. the channel"
    log "NOTE: session's systemd unit) so they pick up $IMAGE; the rollback tag keeps"
    log "NOTE: their image until the next update."
fi
log "Update complete: $IMAGE is $NEW_ID, rollback $NEW_PREV"
