#!/bin/sh
# Rebuild the silent homepage preview and the chapter index from the finished recording.
set -eu
cd "$(dirname "$0")/../public/landing"

# Six seconds per task, in the same order as DEMOS in landing-demo.tsx.
ffmpeg -hide_banner -loglevel error -y -i dex-tour.mp4 -filter_complex "
[0:v]trim=start=28.3:duration=6,setpts=PTS-STARTPTS[a];
[0:v]trim=start=8.3:duration=6,setpts=PTS-STARTPTS[b];
[0:v]trim=start=68.3:duration=6,setpts=PTS-STARTPTS[c];
[0:v]trim=start=108.3:duration=6,setpts=PTS-STARTPTS[d];
[a][b][c][d]concat=n=4:v=1:a=0,crop=1280:720:80:134,fps=24[v]
" -map '[v]' -an -map_metadata -1 -map_chapters -1 -c:v libx264 -threads 6 -crf 20 -preset slow \
  -pix_fmt yuv420p -g 48 -force_key_frames 0,6,12,18 -movflags +faststart dex-preview.mp4

mkdir -p chapters
tmp=$(mktemp -d)
trap 'rm -f "$tmp/frame.png"; rmdir "$tmp"' EXIT
# Each pair is a chapter number and a representative frame's time in seconds.
for pair in 1:12 2:21 3:32 4:41 5:52 6:62 7:71 8:83 9:92 10:101 11:108 12:118 13:131 14:142 15:151 16:158; do
  ffmpeg -loglevel error -ss "${pair#*:}" -i dex-tour.mp4 -vframes 1 \
    -vf 'crop=1280:720:80:134,scale=320:180:flags=lanczos' -y "$tmp/frame.png"
  cwebp -quiet -q 89 "$tmp/frame.png" -o "chapters/${pair%:*}.webp"
done
