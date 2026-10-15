#!/usr/bin/env node
// Uploads a Belehrungen training video to the private `belehrung-videos`
// bucket and registers it as the current version (belehrung_register_video).
//
//   node scripts/belehrungen/register-video.mjs \
//     --training sicherheit|folgebelehrung --file /path/video.mp4 \
//     [--subtitles /path/video.de.vtt] [--duration 540] [--execute]
//
// WITHOUT --execute nothing is uploaded or registered: the script only
// checks the file and prints what it would do. The video files are never
// committed to Git; this script is the only way they reach the bucket.
//
// Environment (same names as the app): SUPABASE_INTERNAL_URL (or
// NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY. Run it on the server
// against the loopback gateway (http://127.0.0.1:8000), not through the
// public nginx proxy (which caps bodies at 15m). The Storage service's own
// global file-size limit must allow the file (docs/belehrungen-portal.md).
// Stored path is content-addressed: <training>/<sha256>.mp4 — re-running with
// the same file is idempotent, a new file never overwrites an old one.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";

const { values } = parseArgs({
  options: {
    training: { type: "string" },
    file: { type: "string" },
    subtitles: { type: "string" },
    duration: { type: "string" },
    execute: { type: "boolean", default: false },
  },
});

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

if (!["sicherheit", "folgebelehrung"].includes(values.training ?? "")) fail("--training must be sicherheit or folgebelehrung");
if (!values.file) fail("--file is required");

const info = await stat(values.file).catch(() => null);
if (!info?.isFile()) fail(`file not found: ${values.file}`);
if (!values.file.toLowerCase().endsWith(".mp4")) fail("the video must be an .mp4 file");

const bytes = await readFile(values.file);
const sha256 = createHash("sha256").update(bytes).digest("hex");

let duration = values.duration ? Number(values.duration) : NaN;
if (!Number.isFinite(duration)) {
  try {
    duration = Number(
      execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", values.file], {
        encoding: "utf8",
      }).trim(),
    );
  } catch {
    fail("could not read the duration: install ffprobe or pass --duration <seconds>");
  }
}
duration = Math.round(duration);
if (!(duration > 0)) fail("invalid duration");

const videoPath = `${values.training}/${sha256}.mp4`;
const subtitlePath = values.subtitles ? `${values.training}/${sha256}.de.vtt` : null;

console.log({ training: values.training, videoPath, subtitlePath, byteSize: info.size, durationSeconds: duration, sha256 });

if (!values.execute) {
  console.log("dry run: nothing uploaded or registered (pass --execute to proceed)");
  process.exit(0);
}

const url = process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) fail("SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY are required");

const supabase = createClient(url, key, { auth: { persistSession: false } });
const bucket = supabase.storage.from("belehrung-videos");

async function upload(path, body, contentType) {
  const { error } = await bucket.upload(path, body, { contentType, upsert: false });
  // Content-addressed: an existing object with this name is the same bytes.
  if (error && !/already exists|Duplicate/i.test(error.message)) fail(`upload failed (${path}): ${error.message}`);
}

await upload(videoPath, bytes, "video/mp4");
if (subtitlePath) await upload(subtitlePath, await readFile(values.subtitles), "text/vtt");

const { data, error } = await supabase.rpc("belehrung_register_video", {
  p_training: values.training,
  p_storage_path: videoPath,
  p_sha256: sha256,
  p_byte_size: info.size,
  p_duration_seconds: duration,
  p_subtitle_path: subtitlePath,
});
if (error) fail(`registration failed: ${error.message}`);
console.log(`registered ${values.training} video version ${data}`);
