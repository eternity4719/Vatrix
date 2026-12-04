#!/usr/bin/env bash
# How seeded audio variants survive a video platform, against the shipped
# spectrum mirror (GitHub issue #1): the uploader's encode (AAC 192k, as the
# app), a platform transcode, then a restore on the viewer's 8192-point grid
# shifted off the scramble's, scored against the source with the treble cut
# the mirror applies anyway.
#
#   source -> scramble (16384 grid) -> AAC 192k = upload -> platform model -> restore (8192 grid, shifted)
#   source -> treble cut = reference; reference -> same encodes = plain (what the platform does to any track)
#
# Platform models: aac128 and aac64 (Bilibili-like tiers), opus96 (YouTube-like).
#
# Usage (Git Bash, from anywhere):
#   scripts/experiment/audio_compare.sh <audio or video> [schemes file] [seconds long] [seconds start] [clip name]
# Schemes default to audio_schemes.txt next to this script, one per line:
#   <name> <flip|perm> <segments>
# Results are appended to target/experiment/audio_compare/results.csv:
#   clip, platform, scheme, SNR plain, SNR restored, worst third-octave band drop vs plain (dB),
#   that band's centre (Hz), mean band drop (dB), leak
# Leak is how much of the source's spectral shape is left in the scrambled
# track (1 = all of it, 0 = none), see `audio_variants leak`.
# Next to the CSV, <clip>/0-原声.wav, <scheme>-打乱后.wav and <scheme>-还原后.wav (aac128) are for listening.
#
# Findings, 2026-12, 39 s of TTS speech and 30 s of piano music, seed "compare"
# (aac128 SNR restored, plain 33.5 speech / 24.2 music; worst band drop; leak on speech):
#   mirror (shipped)   27.7 / 15.2   8 dB at 4 kHz        leak 0.06
#   flip 2 / 4 / 8     24.4 / 21.1 / 20.9 speech, 15.7–16.5 music
#                      15–29 dB at the segment edges      leak 0.31 / 0.46 / 0.66
#   perm 4 / 8 / 16    21.3 / 21.3 / 17.7 speech, 13.3–15.6 music
#                      13–29 dB at the segment edges      leak 0.23 / 0.00 / 0.15
# A 40 s pop song with vocals (plain 17.9): mirror 14.3, flip 2/4/8 15.8/16.2/15.7
# (leak 0.09/0.22/0.52), perm 4/8/16 14.9/13.8/14.5 (leak 0.00/-0.08/0.11).
# Flipping segments in place keeps the coarse spectral shape, so more segments
# give away more of the voice, not less. Moving segments with a seeded order
# hides as much as the mirror and ties the audio to the seed, at ~6 dB SNR on
# speech and a narrow band of damage at each edge; whether that is audible
# decides it, see the WAVs.
# Listened 2026-12-04: a familiar song is recognisable after every variant
# alike (rhythm and melody contour survive any frequency-only scramble), so
# the seeded variants buy nothing over the mirror. Format unchanged.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FFMPEG="$ROOT/tools/ffmpeg/ffmpeg.exe"
TOOL="$ROOT/target/release/examples/audio_variants.exe"
SOURCE=$1
SCHEMES=${2:-$HERE/audio_schemes.txt}
SECONDS_LONG=${3:-30}
START=${4:-0}
PLATFORMS="aac128 aac64 opus96"
SEED=compare
WORK="$ROOT/target/experiment/audio_compare"

mkdir -p "$WORK"
cargo build --release --example audio_variants --manifest-path "$ROOT/Cargo.toml" >&2
clip=${5:-$(basename "${SOURCE%.*}")}
mkdir -p "$WORK/$clip"
cd "$WORK"
RAW="-f f32le -ar 48000 -ac 2"

"$FFMPEG" -v error -y -ss "$START" -t "$SECONDS_LONG" -i "$SOURCE" -vn $RAW src.f32 </dev/null
# The scramble's input cut alone, with nothing moved.
"$TOOL" scramble none 1 "$SEED" src.f32 ref.f32

encode() { # <in.f32> <platform> <out.f32>
  local args
  case $2 in
    aac128) args="-c:a aac -b:a 128k" ;;
    aac64) args="-c:a aac -b:a 64k" ;;
    opus96) args="-c:a libopus -b:a 96k" ;;
  esac
  local ext=m4a; [ "$2" = opus96 ] && ext=webm
  "$FFMPEG" -v error -y $RAW -i "$1" -c:a aac -b:a 192k upload.m4a </dev/null
  "$FFMPEG" -v error -y -i upload.m4a $args "platform.$ext" </dev/null
  "$FFMPEG" -v error -y -i "platform.$ext" $RAW "$3" </dev/null
  rm -f upload.m4a "platform.$ext"
}

wav() { "$FFMPEG" -v error -y $RAW -i "$1" -c:a pcm_s16le "$2" </dev/null; }

for p in $PLATFORMS; do encode ref.f32 "$p" "plain_$p.f32"; done
wav ref.f32 "$clip/0-原声.wav"

while read -r name kind segments; do
  [ -z "$name" ] || [ "${name#\#}" != "$name" ] && continue
  "$TOOL" scramble "$kind" "$segments" "$SEED" src.f32 scrambled.f32
  leak=$("$TOOL" leak ref.f32 scrambled.f32)
  wav scrambled.f32 "$clip/$name-打乱后.wav"
  for p in $PLATFORMS; do
    encode scrambled.f32 "$p" platform.f32
    "$TOOL" restore "$kind" "$segments" "$SEED" platform.f32 restored.f32 8192 3001
    read -r snr_plain snr_restored drop band mean _ _ < <("$TOOL" measure ref.f32 "plain_$p.f32" restored.f32)
    echo "$clip,$p,$name,$snr_plain,$snr_restored,$drop,$band,$mean,$leak" | tee -a results.csv
    [ "$p" = aac128 ] && wav restored.f32 "$clip/$name-还原后.wav"
    rm -f platform.f32 restored.f32
  done
  rm -f scrambled.f32
done < "$SCHEMES"
rm -f src.f32 ref.f32 plain_*.f32
