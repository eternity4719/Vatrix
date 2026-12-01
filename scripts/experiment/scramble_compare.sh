#!/usr/bin/env bash
# How well each scramble scheme survives a video platform: the uploader's
# encode (libx264 crf 16, as the app), a platform transcode, then the app's
# restore, scored against the source with VMAF and PSNR.
#
#   source -> [prescale] -> pad -> scramble_variants -> x264 crf16      = upload
#   upload -> platform model at 2500 and 1200 kbps                       = platform copy
#   platform copy -> scale back to the upload size -> restore -> crop -> VMAF vs source
#
# Platform models:
#   fit     anything over 1920×1080 is first scaled into it, then a fixed bitrate (Bilibili-like)
#   native  the upload size is kept, bitrate scaled by pixel count (YouTube's larger tiers)
# The bitrates are assumptions; absolute scores depend on them, the ranking of schemes much less.
#
# Usage (Git Bash, from anywhere):
#   scripts/experiment/scramble_compare.sh <video> [schemes file] [fit|native] [seconds start]
# Schemes default to scramble_schemes.txt next to this script, one per line:
#   <name> <prescale width> <prescale height> <tile> <margin> <neighbor|mirror> <rotate 0|1>
# Results are appended to target/experiment/scramble_compare/results.csv:
#   clip, kbps, scheme, upload size, platform size, upload MB, VMAF, PSNR-Y
#
# Findings, 2026-12, an 8 s game capture and an 8 s illustrated clip at 1080p
# (VMAF, illustrated clip at 2500 / 1200 kbps, fit model; unscrambled 92.4 / 87.3):
#   tile 32 (padded to 1920×1088, rescaled by the platform) 82.7 / 66.6
#   tile 24 / 40 / 60 / 120 (divide 1080p, no padding)       87.9 / 64.6, 90.8 / 75.9, 91.8 / 80.6, 93.0 / 85.5
#   tile 40 margin 4: fit 87.2 / 74.1 (worse than none); native 91.7 / 79.4 (better, partly the extra bitrate)
#   mirror margins: within ±2 of neighbour margins, no consistent direction
#   prescaling so tile + margin lands exactly on 1920×1080: below tile 40 without margin
#   per-block orientation: within ±0.5, no cost
# Hence: tiles that divide the frame (the app's slider), margin 0 for Bilibili.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FFMPEG="$ROOT/tools/ffmpeg/ffmpeg.exe"
FFPROBE="$ROOT/tools/ffmpeg/ffprobe.exe"
FILTER="$ROOT/target/release/examples/scramble_variants.exe"
SOURCE=$1
SCHEMES=${2:-$HERE/scramble_schemes.txt}
MODE=${3:-fit}
SECONDS_LONG=${4:-8}
START=${5:-0}
RATES="2500 1200"
SEED=compare
WORK="$ROOT/target/experiment/scramble_compare"

mkdir -p "$WORK"
cargo build --release --example scramble_variants --manifest-path "$ROOT/Cargo.toml" >&2
clip=$(basename "${SOURCE%.*}")
src="$WORK/src_$clip.mkv"
# A lossless 1080p30 reference: every score compares against this.
[ -f "$src" ] || "$FFMPEG" -v error -ss "$START" -t "$SECONDS_LONG" -i "$SOURCE" -an \
  -vf "scale=1920:1080,fps=30,format=yuv420p" -c:v ffv1 "$src" </dev/null
cd "$WORK"

metric() { # <restored> → "vmaf,psnr"
  local log=vmaf_$$.json
  "$FFMPEG" -v error -i "$1" -i "$src" -lavfi "[0:v][1:v]libvmaf=log_fmt=json:log_path=$log:n_threads=8:feature=name=psnr" -f null - </dev/null
  node -e "const m=require('./$log').pooled_metrics;console.log(m.vmaf.mean.toFixed(2)+','+m.psnr_y.mean.toFixed(2))"
  rm -f "$log"
}

platform() { # <upload> <kbps> <out>
  local dims w h vf=null rate=$2
  dims=$("$FFPROBE" -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 "$1")
  w=${dims%,*}; h=${dims#*,}
  if [ "$MODE" = native ]; then
    rate=$(( $2 * w * h / (1920 * 1080) ))
  elif [ "$w" -gt 1920 ] || [ "$h" -gt 1080 ]; then
    vf="scale=w=1920:h=1080:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic"
  fi
  "$FFMPEG" -v error -y -i "$1" -vf "$vf" -c:v libx264 -preset medium -b:v "${rate}k" \
    -maxrate "$(( rate * 3 / 2 ))k" -bufsize "$(( rate * 2 ))k" -pix_fmt yuv420p "$3" </dev/null
}

size() { "$FFPROBE" -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$1"; }

for kbps in $RATES; do
  platform "$src" "$kbps" base.mp4
  echo "$clip,$kbps,unscrambled,1920x1080,$(size base.mp4),-,$(metric base.mp4)" | tee -a results.csv
  rm -f base.mp4
done

while read -r name sw sh tile margin fill rotate; do
  [ -z "$name" ] || [ "${name#\#}" != "$name" ] && continue
  ww=$(( (sw + tile - 1) / tile * tile )); wh=$(( (sh + tile - 1) / tile * tile ))
  uw=$(( ww / tile * (tile + 2 * margin) )); uh=$(( wh / tile * (tile + 2 * margin) ))
  # Padding as the app does it: replicated edge pixels.
  prepare="scale=$sw:$sh:flags=bicubic,pad=$ww:$wh:0:0,fillborders=right=$((ww - sw)):bottom=$((wh - sh)):mode=smear"
  "$FFMPEG" -v error -i "$src" -vf "$prepare" -f rawvideo -pix_fmt yuv420p - </dev/null \
    | "$FILTER" scramble "$ww" "$wh" "$tile" "$margin" "$fill" "$rotate" "$SEED" \
    | "$FFMPEG" -v error -y -f rawvideo -pix_fmt yuv420p -s "${uw}x$uh" -r 30 -i - -c:v libx264 -preset medium -crf 16 upload.mp4
  upload_mb=$(awk "BEGIN{printf \"%.1f\", $(stat -c %s upload.mp4)/1048576}")
  for kbps in $RATES; do
    platform upload.mp4 "$kbps" platform.mp4
    # Back to the upload size the way the app does, then restore and undo prescale and padding.
    "$FFMPEG" -v error -i platform.mp4 -vf "scale=$uw:$uh:flags=bicubic" -f rawvideo -pix_fmt yuv420p - </dev/null \
      | "$FILTER" restore "$ww" "$wh" "$tile" "$margin" "$fill" "$rotate" "$SEED" \
      | "$FFMPEG" -v error -y -f rawvideo -pix_fmt yuv420p -s "${ww}x$wh" -r 30 -i - \
          -vf "crop=$sw:$sh:0:0,scale=1920:1080:flags=bicubic" -c:v ffv1 restored.mkv
    echo "$clip,$kbps,$name,${uw}x$uh,$(size platform.mp4),$upload_mb,$(metric restored.mkv)" | tee -a results.csv
    rm -f platform.mp4 restored.mkv
  done
  rm -f upload.mp4
done < "$SCHEMES"
