#!/usr/bin/env bash
# test-chassis-changelog.sh - regression tests for _chassis-changelog.sh.
#
# The bug: chassis_changelog_unreleased's awk exited at the first heading after
# `## Unreleased`. Read from a pipe, that closes the pipe while the writer is
# still writing, and on a changelog with more than a pipe buffer (~64 KB) after
# the section the writer gets SIGPIPE. chassis-update.sh runs under pipefail,
# so its drift healthcheck got rc=141, threw away a correct digest and rolled
# back a good update.
#
# A short changelog cannot show this, so the fixture puts ~200 KB of released
# versions below the Unreleased section. The test asserts rc=0 AND that the
# piped digest equals the file digest, so it fails on the old code.
#
# CHANGELOG_LIB overrides the library under test (used to prove the test fails
# against the pre-fix version).

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_chassis-changelog.sh
source "${CHANGELOG_LIB:-$HERE/_chassis-changelog.sh}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; FAILS=$((FAILS + 1)); }

big="$TMP/CHANGELOG.md"
{
    printf '# Changelog\n\n## Format conventions\n\nprose\n\n'
    printf '## Unreleased\n\n### Fixed\n\n- the thing that matters\n\n'
    for v in $(seq 400 -1 1); do
        printf '## v0.0.%s - 2026-01-01\n\n### Changed\n\n' "$v"
        for _ in 1 2 3 4 5; do
            printf -- '- a released entry long enough to fill the pipe buffer quickly, %s\n' "$v"
        done
        printf '\n'
    done
    # An old note quoting the heading must not re-open capture.
    printf '## v0.0.0 - 2025-01-01\n\n## Unreleased\n\n- must not be captured\n'
} > "$big"

size=$(wc -c < "$big" | tr -d ' ')
if [[ "$size" -gt 131072 ]]; then pass "fixture is ${size} bytes (> 2 pipe buffers)"; else fail "fixture too small: ${size}"; fi

file_digest=$(chassis_unreleased_digest "$big")
pass "file digest: $file_digest"

# Same shape as chassis_container_changelog: a variable printed into the pipe.
gen() { local t; t=$(cat "$big"); printf '%s\n' "$t"; }
for i in 1 2 3; do
    piped=$(gen | chassis_unreleased_digest -)
    rc=$?
    if [[ $rc -eq 0 ]]; then pass "piped run $i rc=0"; else fail "piped run $i rc=$rc (SIGPIPE under pipefail)"; fi
    if [[ "$piped" == "$file_digest" ]]; then pass "piped run $i digest matches"; else fail "piped run $i digest '$piped' != '$file_digest'"; fi
done

body=$(chassis_changelog_unreleased "$big")
if [[ "$body" == *"the thing that matters"* ]]; then pass "section body captured"; else fail "section body missing"; fi
if [[ "$body" == *"must not be captured"* || "$body" == *"released entry"* ]]; then fail "capture leaked past the section"; else pass "capture stops at the next heading"; fi

if [[ $FAILS -eq 0 ]]; then echo "all passed"; else echo "$FAILS failed"; exit 1; fi
