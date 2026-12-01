#!/bin/bash
# check-disk-floor.sh - warn when the disk docker writes to is below the size
# floor for a baked install.
#
# A baked install keeps the chassis base (about 3.2 GB), its own layers (about
# 2 GB more), one rollback of each, build cache during an update, and shares the
# disk with Postgres, Vaultwarden and any second brain. 40 GB is too small: on
# 2026-12-01 a 38 GB box could not build its update. The floor is 80 GB of
# total disk, either a larger server or an attached volume holding docker's
# data root.
#
# Usage: check-disk-floor.sh [path]
#   path   filesystem to check. Default: docker's data root when this host can
#          see it, else /.
# Env: BEHALFBOT_MIN_DISK_GB (default 80).
#
# Exit 0 at or over the floor (or when the size cannot be read), 1 under it.
# Callers treat 1 as a warning: an under-floor box still installs.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=chassis/scripts/_baked-image.sh
source "${SCRIPT_DIR}/_baked-image.sh"

MIN_GB="${BEHALFBOT_MIN_DISK_GB:-80}"
path="${1:-}"
if [[ -z "$path" ]]; then
    if command -v docker >/dev/null 2>&1; then
        path=$(baked_docker_root)
    else
        path="/"
    fi
fi

total=$(baked_total_bytes "$path")
if [[ -z "$total" ]]; then
    echo "disk floor: could not read the size of $path; not checked"
    exit 0
fi
total_gb=$(baked_gb "$total")
# A disk sold as 80 GB reports less once formatted and partitioned (a 40 GB
# server showed 38 GB), so allow 10%. A 40 GB disk is nowhere near either way.
if awk -v t="$total" -v m="$MIN_GB" 'BEGIN { exit !(t >= m * 1073741824 * 0.90) }'; then
    echo "disk floor: $total_gb GB on $path (floor $MIN_GB GB)"
    exit 0
fi
cat <<EOF
WARN: disk floor: $path is $total_gb GB, under the $MIN_GB GB floor for a baked install.
WARN:   The chassis base, the install's layers, one rollback and an update's build
WARN:   cache share this disk with Postgres and Vaultwarden. 40 GB is too small:
WARN:   updates fail to build. Use a server with 80 GB or more (on Hetzner, the
WARN:   CX32 class or larger) or attach a volume and keep docker's image storage on it.
WARN:   See docs/installer-homework.md, Machine.
EOF
exit 1
