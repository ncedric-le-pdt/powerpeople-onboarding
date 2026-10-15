# Compressing the two Belehrungen videos (before any upload)

Goal: fit the videos under the Storage service's 50 MiB limit **without
changing production infrastructure**: Sicherheitsbelehrung about 35–40 MB,
Folgebelehrung about 25–35 MB, with readable text and symbols and clear audio.
Nothing here uploads anything.

Source files on the MacBook (note the leading space in the first name):

| File | Size | Target |
|---|---|---|
| `~/Downloads/ Sicherheits-B.mp4` | 69,959,927 B (~70 MB), ~9 min | 35–40 MB |
| `~/Downloads/Folgebelehrung.mp4` | 45,316,598 B (~45 MB), ~8 min | 25–35 MB |

`ffmpeg`/`ffprobe` are not installed on this Mac: `brew install ffmpeg`.
Work on copies in a scratch folder and leave the originals untouched:

```bash
mkdir -p ~/belehrungen-encode && cd ~/belehrungen-encode
cp ~/Downloads/" Sicherheits-B.mp4" sicherheit-original.mp4
cp ~/Downloads/Folgebelehrung.mp4 folgebelehrung-original.mp4
```

## 1. Inspect the sources first

```bash
for f in sicherheit-original.mp4 folgebelehrung-original.mp4; do
  ffprobe -v error -show_entries format=duration,size,bit_rate \
    -show_entries stream=index,codec_type,codec_name,profile,width,height,r_frame_rate,bit_rate,channels,sample_rate \
    -of default=nw=1 "$f"; echo ----
done
```

For orientation: 70 MB over ~9 min is ~1.04 Mbit/s and 45 MB over ~8 min is
~0.76 Mbit/s. The bitrate budget below is derived from the *measured*
duration, so use the `duration` printed here.

## 2. Pick the bitrate from the duration (two-pass, hits the size reliably)

`target_MB` x 8192 / duration_seconds = total kbit/s; subtract the audio
bitrate (96 kbit/s, mono/stereo speech) to get the video bitrate. Example for
the 9-minute video at 38 MB: 38 x 8192 / 540 = 576 kbit/s total, so about
**480 kbit/s video**. Compute it from the measured duration:

```bash
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 sicherheit-original.mp4)
awk -v d="$dur" -v mb=38 'BEGIN{printf "video kbit/s: %d\n", (mb*8192/d)-96}'
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 folgebelehrung-original.mp4)
awk -v d="$dur" -v mb=30 'BEGIN{printf "video kbit/s: %d\n", (mb*8192/d)-96}'
```

## 3. Encode (H.264 High, AAC, faststart) — two-pass

The filters keep the original frame size (no downscale, so text stays sharp);
if a result is too large, lower the bitrate before touching the resolution.

Values below assume the durations stated above; recompute from step 2 if the measured durations differ:

```bash
# Sicherheitsbelehrung, ~9 min, ~38 MB: video 480k
ffmpeg -y -i sicherheit-original.mp4 -c:v libx264 -profile:v high -pix_fmt yuv420p -preset slow -b:v 480k -maxrate 720k -bufsize 960k -pass 1 -an -f null /dev/null
ffmpeg -y -i sicherheit-original.mp4 -c:v libx264 -profile:v high -pix_fmt yuv420p -preset slow -b:v 480k -maxrate 720k -bufsize 960k -pass 2 -c:a aac -b:a 96k -ar 48000 -movflags +faststart sicherheit.mp4

# Folgebelehrung, ~8 min, ~30 MB: video 400k
ffmpeg -y -i folgebelehrung-original.mp4 -c:v libx264 -profile:v high -pix_fmt yuv420p -preset slow -b:v 400k -maxrate 600k -bufsize 800k -pass 1 -an -f null /dev/null
ffmpeg -y -i folgebelehrung-original.mp4 -c:v libx264 -profile:v high -pix_fmt yuv420p -preset slow -b:v 400k -maxrate 600k -bufsize 800k -pass 2 -c:a aac -b:a 96k -ar 48000 -movflags +faststart folgebelehrung.mp4
```

If the source audio is already clean speech at <= 128 kbit/s you may copy it
instead (`-c:a copy`) to avoid a second lossy generation; check step 1 first.

## 4. Validate before anything is uploaded

```bash
# a) size inside the target and below the 50 MiB limit (52,428,800 bytes)
ls -l sicherheit.mp4 folgebelehrung.mp4

# b) codecs, duration (must match the original within ~1 s), faststart
for f in sicherheit.mp4 folgebelehrung.mp4; do
  ffprobe -v error -show_entries format=duration,size \
    -show_entries stream=codec_type,codec_name,profile,width,height,pix_fmt,bit_rate,sample_rate \
    -of default=nw=1 "$f"; echo ----
done
# expect: h264 (High), yuv420p, aac, same width/height as the original

# c) moov atom is at the front (seeking works without downloading everything)
for f in sicherheit.mp4 folgebelehrung.mp4; do
  python3 - "$f" <<'PY'
import sys
data = open(sys.argv[1], "rb").read(1 << 20)
print(sys.argv[1], "faststart" if 0 <= data.find(b"moov") < data.find(b"mdat") else "NOT faststart")
PY
done

# d) decode the whole file without errors
for f in sicherheit.mp4 folgebelehrung.mp4; do ffmpeg -v error -i "$f" -f null - && echo "$f decodes cleanly"; done

# e) loudness not lowered or clipped compared with the original (EBU R128, compare Integrated LUFS)
for f in sicherheit-original.mp4 sicherheit.mp4 folgebelehrung-original.mp4 folgebelehrung.mp4; do
  echo "== $f"; ffmpeg -nostats -i "$f" -af ebur128=peak=true -f null - 2>&1 | grep -E "I:|True peak" | tail -2
done
```

## 5. Visual and audio review (by a person, required)

Open both files in QuickTime and check, at the moments with the smallest text
and the safety symbols (blue round mandatory signs, pictograms, the 112
sequence, the hygiene steps, the Salmonella/Tätigkeitsverbot slides):

1. text and symbols are as readable as in the original at full screen,
2. no blocking or smearing in fast cuts, no colour banding in flat areas,
3. speech is clear, no pumping or clipping, lip sync unchanged,
4. seeking: drag to the end and back, playback resumes at once (faststart).

If text is soft, raise the video bitrate by ~15 % and re-run step 3 for that
file only (the size budget of 50 MiB leaves room: up to ~560 kbit/s video (about 44 MB) for
the 9-minute file, still under the 50 MiB limit). Do not lower the resolution before
trying a higher bitrate.

## 6. Hand-off

Keep the two encoded files and the `ffprobe` output of step 4. The upload
(dry run first, `--execute` only after approval) is described in
`docs/belehrungen-portal.md`; it uses the **encoded** files, whose SHA-256 is
what the system stores as the video version.
