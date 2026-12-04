#!/usr/bin/env bash
# How many kbps a modem-style audio track keeps through the app's upload
# encode and a platform tier, see examples/audio_modem.rs. Sweeps symbol size
# and carrier density; no source material needed.
#
# Usage (Git Bash, from anywhere): scripts/experiment/modem_compare.sh [seconds]
# Results are appended to target/experiment/modem_compare/results.csv:
#   platform, size, density, lag, Shannon kbps, practical kbps (4 dB gap),
#   on/off error, then the median SNR (dB) in 300 Hz–1k, 1–2k, 2–4k, 4–8k, 8–12k, 12–16k, 16–20k
# Both channels count; a platform that downmixes to mono halves the rates.
#
# Findings, 2026-12, 30 s probes (practical kbps, best size/density; Shannon in brackets):
#   aac128 27 (43)   aac64 7 (15)   aac32 4 (8)   opus96 20 (35)
# A perceptual codec lets noise mask noise: a dense probe keeps only 3–8 dB per
# carrier below 4 kHz, less above, and nothing above ~16 kHz (aac128) or ~4 kHz
# (aac32). Thinning the carriers raises their SNR but on/off detection fails
# (20–70 % errors), so it never pays. A compressed track would get Opus ~24k at
# the best Bilibili tier and ~6–7k at the 64k tier: speech only. Not pursued.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FFMPEG="$ROOT/tools/ffmpeg/ffmpeg.exe"
TOOL="$ROOT/target/release/examples/audio_modem.exe"
SECONDS_LONG=${1:-30}
SIZES="512 1024 2048"
DENSITIES="1 0.5 0.25 0.1"
PLATFORMS="aac128 aac64 aac32 opus96"
SEED=modem
WORK="$ROOT/target/experiment/modem_compare"

mkdir -p "$WORK"
cargo build --release --example audio_modem --manifest-path "$ROOT/Cargo.toml" >&2
cd "$WORK"
source "$HERE/platform_audio.sh"

for size in $SIZES; do
  for density in $DENSITIES; do
    "$TOOL" gen "$size" "$density" "$SECONDS_LONG" "$SEED" probe.f32
    for p in $PLATFORMS; do
      encode probe.f32 "$p" received.f32
      line=$("$TOOL" measure "$size" "$density" "$SECONDS_LONG" "$SEED" received.f32)
      echo "$p,$size,$density,${line// /,}" | tee -a results.csv
      rm -f received.f32
    done
    rm -f probe.f32
  done
done
