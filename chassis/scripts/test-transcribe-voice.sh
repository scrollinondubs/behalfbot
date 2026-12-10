#!/usr/bin/env bash
# Tests transcribe-voice.sh model resolution and first-use download
# (behalfbot#368) against stub curl, whisper-cli, ffmpeg, uname and sha256sum.
# No network, no real model. Needs flock (util-linux), so run it on Linux.
#
#   bash chassis/scripts/test-transcribe-voice.sh
# shellcheck disable=SC2016,SC2034
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/transcribe-voice.sh"
PINNED_SHA="1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"
PINNED_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin"

if ! command -v flock >/dev/null 2>&1; then
  echo "FAIL - flock not found; this suite needs Linux (util-linux)"
  exit 1
fi

REAL_SHA256SUM="$(command -v sha256sum)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
echo "fake audio" > "$T/note.ogg"

# curl: logs its URL, writes $CURL_BODY to the -o file, optionally sleeps
# (to widen the race window) or fails.
cat > "$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
out=""; url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --retry|--connect-timeout) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "$url" >> "$STUB_LOG_DIR/curl.log"
[[ "${CURL_FAIL:-0}" == "1" ]] && exit 22
sleep "${CURL_SLEEP:-0}"
printf '%s' "$CURL_BODY" > "$out"
EOF
# sha256sum: reports the pinned hash for the stand-in model body only, so the
# script's own comparison against its pinned value is what gets exercised.
cat > "$T/bin/sha256sum" <<EOF
#!/usr/bin/env bash
if [[ "\$(cat "\$1")" == "GOOD-MODEL" ]]; then echo "$PINNED_SHA  \$1"; else "$REAL_SHA256SUM" "\$1"; fi
EOF
# whisper-cli: logs the model it was given and writes a transcript.
cat > "$T/bin/whisper-cli" <<'EOF'
#!/usr/bin/env bash
m=""; of=""
while [[ $# -gt 0 ]]; do
  case "$1" in -m) m="$2"; shift 2 ;; -of) of="$2"; shift 2 ;; *) shift ;; esac
done
echo "$m" >> "$STUB_LOG_DIR/whisper.log"
[[ -f "$m" ]] || exit 3
# The real binary echoes the transcript on stdout too.
echo "hello from the stub"
echo "hello from the stub" > "$of.txt"
EOF
cat > "$T/bin/ffmpeg" <<'EOF'
#!/usr/bin/env bash
for last; do :; done
: > "$last"
EOF
cat > "$T/bin/uname" <<'EOF'
#!/usr/bin/env bash
echo "${STUB_UNAME:-Linux}"
EOF
chmod +x "$T/bin/"*

export PATH="$T/bin:$PATH"
export STUB_LOG_DIR="$T"

fails=0
check() { if eval "$2"; then echo "ok   - $1"; else echo "FAIL - $1"; fails=$((fails + 1)); fi; }

reset() {
  rm -rf "$T/cust" "$T/curl.log" "$T/whisper.log"
  mkdir -p "$T/cust"
  : > "$T/curl.log"; : > "$T/whisper.log"
  export CUSTOMER_HOME="$T/cust"
  unset WHISPER_MODEL_PATH WHISPER_CLI CURL_FAIL CURL_SLEEP STUB_UNAME CHASSIS_HOME
  export CURL_BODY="GOOD-MODEL"
}
run() { RC=0; OUT="$(bash "$SCRIPT" "$T/note.ogg" 2>"$T/err")" || RC=$?; }
MODEL_REL="state/whisper/ggml-small.bin"
curl_calls() { wc -l < "$T/curl.log" | tr -d ' '; }

# 1. First use on Linux: downloads the pinned URL into the customer volume.
reset
run
check "first use: exit 0" '[[ $RC == 0 ]]'
check "first use: stdout is the transcript only" '[[ "$OUT" == "hello from the stub" ]]'
check "first use: one download" '[[ $(curl_calls) == 1 ]]'
check "first use: pinned URL" '[[ "$(cat "$T/curl.log")" == "$PINNED_URL" ]]'
check "first use: model saved under CUSTOMER_HOME/state/whisper" '[[ "$(cat "$T/cust/$MODEL_REL")" == "GOOD-MODEL" ]]'
check "first use: no .part left behind" '[[ ! -e "$T/cust/$MODEL_REL.part" ]]'
check "first use: whisper-cli got the persisted model" '[[ "$(cat "$T/whisper.log")" == "$T/cust/$MODEL_REL" ]]'
check "first use: progress note on stderr" 'grep -q "downloading it once" "$T/err"'

# 2. Existing model is reused, never re-downloaded.
: > "$T/curl.log"; : > "$T/whisper.log"
run
check "existing: exit 0" '[[ $RC == 0 ]]'
check "existing: no download" '[[ $(curl_calls) == 0 ]]'
check "existing: transcript" '[[ "$OUT" == "hello from the stub" ]]'

# 3. Checksum mismatch: refused against the real pinned hash, nothing kept.
reset
export CURL_BODY="TAMPERED"
run
check "mismatch: non-zero exit" '[[ $RC != 0 ]]'
check "mismatch: says checksum mismatch" 'grep -q "checksum mismatch" "$T/err"'
check "mismatch: names the pinned hash" 'grep -q "$PINNED_SHA" "$T/err"'
check "mismatch: no model kept" '[[ ! -e "$T/cust/$MODEL_REL" ]]'
check "mismatch: no .part kept" '[[ ! -e "$T/cust/$MODEL_REL.part" ]]'
check "mismatch: whisper-cli never ran" '[[ ! -s "$T/whisper.log" ]]'
check "mismatch: stdout empty" '[[ -z "$OUT" ]]'

# 4. Download failure: loud, nothing kept.
reset
export CURL_FAIL=1
run
check "curl fails: non-zero exit" '[[ $RC != 0 ]]'
check "curl fails: says download failed" 'grep -q "download failed" "$T/err"'
check "curl fails: no model or .part" '[[ ! -e "$T/cust/$MODEL_REL" && ! -e "$T/cust/$MODEL_REL.part" ]]'

# 5. Explicit WHISPER_MODEL_PATH wins and is never downloaded into.
reset
echo "custom" > "$T/custom.bin"
export WHISPER_MODEL_PATH="$T/custom.bin"
run
check "override: exit 0" '[[ $RC == 0 ]]'
check "override: whisper-cli got the override" '[[ "$(cat "$T/whisper.log")" == "$T/custom.bin" ]]'
check "override: no download" '[[ $(curl_calls) == 0 ]]'
check "override: nothing written to the default path" '[[ ! -e "$T/cust/$MODEL_REL" ]]'
export WHISPER_MODEL_PATH="$T/missing.bin"
run
check "override missing: non-zero exit" '[[ $RC != 0 ]]'
check "override missing: names the path" 'grep -q "$T/missing.bin" "$T/err"'
check "override missing: no download" '[[ $(curl_calls) == 0 ]]'

# 6. macOS keeps the Homebrew default and never downloads.
reset
export STUB_UNAME=Darwin
run
check "macOS: non-zero exit without brew model" '[[ $RC != 0 ]]'
check "macOS: Homebrew path" 'grep -q "/opt/homebrew/share/whisper-cpp/ggml-small.bin" "$T/err"'
check "macOS: no download" '[[ $(curl_calls) == 0 ]]'

# 6b. Old image without whisper-cli: refuses before downloading 470 MB.
reset
export WHISPER_CLI=/nonexistent/whisper-cli
run
check "no whisper-cli: non-zero exit" '[[ $RC != 0 ]]'
check "no whisper-cli: points at the image" 'grep -q "update the image" "$T/err"'
check "no whisper-cli: no download" '[[ $(curl_calls) == 0 ]]'
check "no whisper-cli: no model file" '[[ ! -e "$T/cust/$MODEL_REL" ]]'
unset WHISPER_CLI

# 7. Two notes at once: the lock means one download, both transcribe.
reset
export CURL_SLEEP=1
( bash "$SCRIPT" "$T/note.ogg" > "$T/out1" 2>"$T/err1"; echo $? > "$T/rc1" ) &
( bash "$SCRIPT" "$T/note.ogg" > "$T/out2" 2>"$T/err2"; echo $? > "$T/rc2" ) &
wait
check "concurrent: both exit 0" '[[ "$(cat "$T/rc1")" == 0 && "$(cat "$T/rc2")" == 0 ]]'
check "concurrent: exactly one download" '[[ $(curl_calls) == 1 ]]'
check "concurrent: both transcribed" '[[ "$(cat "$T/out1")" == "hello from the stub" && "$(cat "$T/out2")" == "hello from the stub" ]]'

# 8. No CUSTOMER_HOME on Linux outside the container: clear error, no download.
reset
unset CUSTOMER_HOME
if [[ ! -d /app/customer ]]; then
  run
  check "no CUSTOMER_HOME: non-zero exit" '[[ $RC != 0 ]]'
  check "no CUSTOMER_HOME: says so" 'grep -q "CUSTOMER_HOME is not set" "$T/err"'
  check "no CUSTOMER_HOME: no download" '[[ $(curl_calls) == 0 ]]'
fi

echo
if (( fails > 0 )); then echo "$fails failed"; exit 1; fi
echo "all passed"
