#!/usr/bin/env bash
# _instance-prefix.sh - turn INSTANCE_NAME into an env var name prefix.
#
# INSTANCE_NAME is a display name and may carry accents or spaces ("Zoë",
# "Ana Bot"). Scripts look up per-instance vars like ZOE_OPS_WEBHOOK_URL, and
# a raw uppercase of "Zoë" gives ZOë_, which bash rejects as an invalid
# variable name and aborts the caller. This keeps the prefix to [A-Z0-9_].
#
#   source "$(dirname "${BASH_SOURCE[0]}")/_instance-prefix.sh"
#   INSTANCE_PREFIX="$(instance_prefix "${INSTANCE_NAME:-}")"
#
# Prints "<NAME>_" or nothing when no ASCII is left. Accents are
# transliterated with iconv when it can (C.UTF-8 is needed: glibc turns
# every accented letter into "?" in the C locale), otherwise stripped.

instance_prefix() {
    local s
    s=$(printf '%s' "$1" | LC_ALL=C.UTF-8 iconv -f UTF-8 -t ASCII//TRANSLIT 2>/dev/null) || true
    [[ -n "$s" ]] || s=$1
    s=$(printf '%s' "$s" | LC_ALL=C tr -cd 'A-Za-z0-9 _-' | LC_ALL=C tr ' a-z-' '_A-Z_')
    [[ "$s" =~ ^[0-9] ]] && s="_$s"
    [[ -n "$s" ]] && printf '%s_' "$s"
    return 0
}
