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
# the best Bilibili tier and ~6–7k at the 64k tier: speech only.
# aac192 / opus160 (added later): 31–42 / 29–35 kbps.
#
# On Bilibili itself, 2026-12-04: a private 90 s upload (AAC 192k, three 30 s
# probes: 2048/1, 2048/0.5, 1024/1), every audio tier fetched back with the
# uploader's cookies (practical kbps per probe):
#   30280  AAC-LC 48 kHz stereo, ~250 kbps (variable rate, maxed out by the probe)  48 / 70 / 65
#   30232  ~123 kbps, nothing above ~16 kHz                                          34 / 37 / 39
#   30216  ~66 kbps, nothing above ~4 kHz                                            9 / 8 / 9
# The top tier is nearly as good as the upload itself (50 / 74 / 68). A viewer
# script that fetches 30280 on its own, whatever tier the player picked,
# could carry Opus ~48k; from the middle tier, ~24k. These rates assume
# perfect sync and a channel estimate over the whole probe.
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
