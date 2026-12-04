#!/usr/bin/env bash
# How many Mbps a picture of data blocks keeps through the app's upload
# encode and a platform transcode, see examples/video_modem.rs. Sweeps block
# size and levels; no source material needed.
#
# Usage (Git Bash, from anywhere): scripts/experiment/video_modem_compare.sh [frames] [fit|native]
# Results are appended to target/experiment/video_modem_compare/results.csv:
#   stage (upload or platform kbps), block, levels, then per plane Y/U/V
#   "bits per square, nearest-level error", Mbps all planes, Mbps luma only (30 fps)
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
