#!/usr/bin/env bash
# How many Mbps a picture of data blocks keeps through the app's upload
# encode and a platform transcode, see examples/video_modem.rs. Sweeps block
# size and levels; no source material needed.
#
# Usage (Git Bash, from anywhere): scripts/experiment/video_modem_compare.sh [frames] [fit|native]
# Results are appended to target/experiment/video_modem_compare/results.csv:
#   stage (upload or platform kbps), block, levels, then per plane Y/U/V
#   "bits per square, nearest-level error", Mbps all planes, Mbps luma only (30 fps)
#
# Findings, 2026-12, 150 frames, fit model (Mbps at platform 4700 / 2500 / 1200 kbps):
#   16 px, 4 levels   1.44 / 0.34 / 0.13   (at 4700 nearly error-free: squares match the 16×16 macroblocks)
#   16 px, 8 levels   1.25 / 0.38 / 0.12
#   4–12 px, any      0.5–1.1 / 0.2–0.4 / ≤0.1
# Random data every frame leaves the encoder nothing to predict, so the payload
# is capped at ~30 % of the platform bitrate at best and collapses below it.
# A hidden video would get ~1.1 Mbps after sync and coding overhead at a
# 4.7 Mbps 1080p tier, against near-platform quality for the tile shuffle.
#
# On Bilibili itself, 2026-12-04: a private 60 s upload, four 15 s segments
# (16/4, 16/8, 12/8, 8/4), every AVC tier fetched back with the uploader's
# cookies (Mbps carried per segment; the tier's own bitrate for that segment):
#   112 1080p high bitrate (members)  1.45 / 2.17 / 2.69 / 5.02   (11–19 Mbps)
#   80  1080p (logged in)             1.42 / 1.81 / 1.61 / 5.02   (5–13 Mbps)
#   64  720p                          0.77 / 0.62 / 2.40 / 1.08   (3–5.5 Mbps)
#   32  480p                          0.49 / 0.35 / 0.35 / 0.44
# Bilibili's rate follows the content: the 8 px segment drew 13 Mbps at 1080p
# and kept ~5 Mbps of data, far above the fixed-rate model. A viewer script
# fetching tier 80 with the viewer's login could carry a ~4 Mbps hidden video.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FFMPEG="$ROOT/tools/ffmpeg/ffmpeg.exe"
FFPROBE="$ROOT/tools/ffmpeg/ffprobe.exe"
TOOL="$ROOT/target/release/examples/video_modem.exe"
FRAMES=${1:-150}
MODE=${2:-fit}
CONFIGS="4,2 4,4 6,4 8,2 8,4 8,8 12,4 12,8 16,4 16,8"
RATES="4700 2500 1200"
SEED=video-modem
WORK="$ROOT/target/experiment/video_modem_compare"

mkdir -p "$WORK"
cargo build --release --example video_modem --manifest-path "$ROOT/Cargo.toml" >&2
cd "$WORK"
source "$HERE/platform_video.sh"

decode() { "$FFMPEG" -v error -i "$1" -f rawvideo -pix_fmt yuv420p - </dev/null; }

for config in $CONFIGS; do
  block=${config%,*}; levels=${config#*,}
  "$TOOL" gen "$block" "$levels" "$FRAMES" "$SEED" | upload_encode 1920 1080 upload.mp4
  upload_mb=$(awk "BEGIN{printf \"%.0f\", $(stat -c %s upload.mp4) * 8 / 1000 / ($FRAMES / 30)}")
  echo "upload($upload_mb kbps),$block,$levels,$(decode upload.mp4 | "$TOOL" measure "$block" "$levels" "$FRAMES" "$SEED")" | tee -a results.csv
  for kbps in $RATES; do
    platform upload.mp4 "$kbps" platform.mp4
    echo "$kbps,$block,$levels,$(decode platform.mp4 | "$TOOL" measure "$block" "$levels" "$FRAMES" "$SEED")" | tee -a results.csv
    rm -f platform.mp4
  done
  rm -f upload.mp4
done
