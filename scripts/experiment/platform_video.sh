# Sourced by the video experiments: what a picture goes through between the
# app and a viewer. Needs FFMPEG and FFPROBE set; MODE picks the platform model.
#   fit     anything over 1920×1080 is first scaled into it, then a fixed bitrate (Bilibili-like)
#   native  the upload size is kept, bitrate scaled by pixel count (YouTube's larger tiers)
# The bitrates are assumptions; absolute scores depend on them, the ranking of schemes much less.
# x264 runs on 6 threads so a sweep leaves the machine usable.
MODE=${MODE:-fit}
X264_THREADS=6

# The app's upload encode: raw yuv420p on stdin.
upload_encode() { # <width> <height> <out.mp4>
  "$FFMPEG" -v error -y -f rawvideo -pix_fmt yuv420p -s "${1}x$2" -r 30 -i - \
    -c:v libx264 -preset medium -crf 16 -threads "$X264_THREADS" "$3"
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
    -maxrate "$(( rate * 3 / 2 ))k" -bufsize "$(( rate * 2 ))k" -pix_fmt yuv420p \
    -threads "$X264_THREADS" "$3" </dev/null
}
