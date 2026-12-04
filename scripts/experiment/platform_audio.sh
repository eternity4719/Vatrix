# Sourced by the audio experiments: what a track goes through between the
# app and a viewer. Needs FFMPEG set; works in the current directory.
RAW="-f f32le -ar 48000 -ac 2"

# The app's upload encode (AAC 192k), then a platform tier, decoded back to raw.
#   aac192 / aac128 / aac64 / aac32: Bilibili-like tiers (ffmpeg's own AAC-LC;
#   Bilibili serves AAC-LC 48 kHz, the upper tiers variable-rate)
#   opus96 / opus160: YouTube-like (format 251 runs ~130–160k)
encode() { # <in.f32> <platform> <out.f32>
  local args ext=m4a
  case $2 in
    aac192) args="-c:a aac -b:a 192k" ;;
    aac128) args="-c:a aac -b:a 128k" ;;
    aac64) args="-c:a aac -b:a 64k" ;;
    aac32) args="-c:a aac -b:a 32k" ;;
    opus96) args="-c:a libopus -b:a 96k"; ext=webm ;;
    opus160) args="-c:a libopus -b:a 160k"; ext=webm ;;
    *) echo "unknown platform $2" >&2; return 1 ;;
  esac
  "$FFMPEG" -v error -y $RAW -i "$1" -c:a aac -b:a 192k upload.m4a </dev/null
  "$FFMPEG" -v error -y -i upload.m4a $args "platform.$ext" </dev/null
  "$FFMPEG" -v error -y -i "platform.$ext" $RAW "$3" </dev/null
  rm -f upload.m4a "platform.$ext"
}

wav() { "$FFMPEG" -v error -y $RAW -i "$1" -c:a pcm_s16le "$2" </dev/null; }
