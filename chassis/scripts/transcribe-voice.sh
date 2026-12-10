#!/bin/bash
# transcribe-voice.sh - transcribe an audio file using whisper-cli (whisper.cpp).
#
# Usage: transcribe-voice.sh <audio-file-path>
# Supports: ogg, mp3, wav, flac, m4a (converts to 16kHz mono WAV first)
# Prints the plain text transcription on stdout; everything else goes to stderr.
#
# Model path:
#   WHISPER_MODEL_PATH set   - used as is, never downloaded.
#   macOS                    - /opt/homebrew/share/whisper-cpp/ggml-small.bin
#                              (brew install whisper-cpp whisper-cpp-models).
#   Linux                    - $CUSTOMER_HOME/state/whisper/ggml-small.bin, which
#                              lives on the customer volume and survives a
#                              container restart ($HOME does not). Missing on
#                              first use, it is downloaded (about 470 MB) from a
#                              pinned Hugging Face revision and checked against
#                              a pinned SHA-256 (behalfbot#368).
#
# Environment overrides:
#   WHISPER_MODEL_PATH  - explicit model file
#   WHISPER_CLI         - defaults to `whisper-cli` from PATH

set -euo pipefail

MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin"
MODEL_SHA256="1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"

INPUT="${1:-}"

if [[ -z "$INPUT" || ! -f "$INPUT" ]]; then
  echo "ERROR: usage: transcribe-voice.sh <audio-file-path>" >&2
  exit 1
fi

WHISPER="${WHISPER_CLI:-whisper-cli}"
AUTO_DOWNLOAD=0

if [[ -n "${WHISPER_MODEL_PATH:-}" ]]; then
  MODEL="$WHISPER_MODEL_PATH"
elif [[ "$(uname -s)" == "Darwin" ]]; then
  MODEL="/opt/homebrew/share/whisper-cpp/ggml-small.bin"
else
  state_root="${CUSTOMER_HOME:-${CHASSIS_HOME:-}}"
  if [[ -z "$state_root" && -d /app/customer ]]; then
    state_root="/app/customer"
  fi
  if [[ -z "$state_root" ]]; then
    echo "ERROR: CUSTOMER_HOME is not set, so there is nowhere to keep the Whisper model." >&2
    echo "Set CUSTOMER_HOME, or set WHISPER_MODEL_PATH to a ggml model file." >&2
    exit 1
  fi
  MODEL="$state_root/state/whisper/ggml-small.bin"
  AUTO_DOWNLOAD=1
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Runs in a subshell so the lock fd closes before ffmpeg and whisper-cli start;
# otherwise every later note would queue behind the lock while one transcribes.
download_model() (
  dir="$(dirname "$MODEL")"
  part="$MODEL.part"
  mkdir -p "$dir"
  exec 9>"$dir/.download.lock"
  if ! command -v flock >/dev/null 2>&1; then
    echo "ERROR: flock not found; cannot download the Whisper model safely." >&2; exit 1
  fi
  if ! flock -w 1800 9; then
    echo "ERROR: timed out waiting for another Whisper model download to finish" >&2
    exit 1
  fi
  if [[ -f "$MODEL" ]]; then
    exit 0
  fi
  # The .part is kept when curl fails or the caller kills this run (the
  # agent's Bash tool times out at 2 minutes by default), and `-C -` resumes
  # it next time. It is only ever trusted after the checksum below.
  if [[ -s "$part" ]]; then
    echo "Resuming the Whisper model download at $part..." >&2
  else
    echo "Whisper model not found at $MODEL; downloading it once (about 470 MB)..." >&2
  fi
  if ! curl -fsSL -C - --retry 3 --connect-timeout 30 -o "$part" "$MODEL_URL"; then
    echo "ERROR: Whisper model download failed from $MODEL_URL; the next run resumes it" >&2
    exit 1
  fi
  got="$(sha256_of "$part")"
  if [[ "$got" != "$MODEL_SHA256" ]]; then
    rm -f "$part"
    echo "ERROR: Whisper model checksum mismatch (expected $MODEL_SHA256, got $got); download deleted" >&2
    exit 1
  fi
  chmod 0644 "$part"
  mv -f "$part" "$MODEL"
  echo "Whisper model saved to $MODEL" >&2
)

# Checked before any model download: a live chassis tree can run this script
# on an older image that has no whisper-cli, and 470 MB would be wasted.
if ! command -v "$WHISPER" >/dev/null 2>&1; then
  echo "ERROR: $WHISPER not on PATH (set WHISPER_CLI to override)." >&2
  echo "On a container install this means the chassis image predates behalfbot#368; update the image." >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ERROR: ffmpeg required to convert audio to 16kHz WAV" >&2
  exit 1
fi

if [[ ! -f "$MODEL" ]]; then
  if (( AUTO_DOWNLOAD )); then
    download_model
  else
    echo "ERROR: Whisper model not found at $MODEL" >&2
    echo "Set WHISPER_MODEL_PATH to your local install path, or install whisper.cpp:" >&2
    echo "  macOS: brew install whisper-cpp && brew install whisper-cpp-models" >&2
    echo "  Linux: unset WHISPER_MODEL_PATH and the model downloads on first use" >&2
    exit 1
  fi
fi

# whisper-cli only reliably reads WAV - convert with ffmpeg
WAV_FILE="$(mktemp /tmp/whisper-XXXXXX.wav)"
trap 'rm -f "$WAV_FILE" "${WAV_FILE%.wav}.txt"' EXIT

ffmpeg -y -i "$INPUT" -ar 16000 -ac 1 -c:a pcm_s16le "$WAV_FILE" 2>/dev/null

rc=0
"$WHISPER" \
  -m "$MODEL" \
  -f "$WAV_FILE" \
  -nt \
  --output-txt \
  -of "${WAV_FILE%.wav}" >/dev/null 2>/dev/null || rc=$?
if (( rc == 132 )); then
  if [[ "$(uname -m)" == "x86_64" ]]; then
    echo "ERROR: whisper-cli crashed with an illegal instruction: this CPU lacks AVX2, which the chassis image's whisper-cli build requires (x86-64-v3)." >&2
  else
    echo "ERROR: whisper-cli crashed with an illegal instruction: it was built for a newer CPU than this one." >&2
  fi
  echo "Install a whisper-cli built on this machine and set WHISPER_CLI to it." >&2
  exit 1
elif (( rc != 0 )); then
  echo "ERROR: whisper-cli failed (exit $rc)" >&2
  exit 1
fi

# whisper-cli also echoes the transcript on stdout; the .txt is the one copy
# we print, so a note is never returned twice.
cat "${WAV_FILE%.wav}.txt"
