#!/usr/bin/env node
// READ-ONLY, resource-bounded scan of stored applicant documents with the same
// content check the upload path now applies (lib/uploads/file-content.ts).
// Changes nothing: no insert/update/delete/upload, no e-mail, no timer.
// Prints AGGREGATE counts only: no applicant, file name, storage path or row id
// is ever written to stdout, stderr or any log.
//
//   # 1. Dry run (default): counts rows, downloads nothing.
//   node --env-file=.env.production scripts/sec-01-v3/scan-stored-uploads.mjs \
//     --confirm-host <host of SUPABASE_INTERNAL_URL>
//   # 2. Scan one bounded batch; run again to continue from the saved cursor.
//   node --env-file=.env.production scripts/sec-01-v3/scan-stored-uploads.mjs \
//     --confirm-host <host> --download --limit 200
//
// Needs Node >= 22.18 (imports the TypeScript check directly, no build step).
// See docs/sec-01-v2-v3/scan-plan.md.

import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { inspectUploadContent, MAX_IMAGE_PIXELS } from "../../lib/uploads/file-content.ts";
import { safeDocumentFilename } from "../../lib/uploads/safe-filename.ts";

const BUCKET = "applicant-documents";
const HARD_LIMIT_PER_RUN = 5000;
const DEFAULTS = { limit: 200, pauseMs: 250, maxBytesPerRun: 500 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024 };
const SIZE_BUCKETS = [
  ["<1MB", 1024 * 1024],
  ["1-3MB", 3 * 1024 * 1024],
  ["3-6MB", 6 * 1024 * 1024],
  ["6-10MB", 10 * 1024 * 1024],
];

const bump = (map, key, by = 1) => {
  map[key] = (map[key] ?? 0) + by;
};
const sizeBucket = (bytes) => SIZE_BUCKETS.find(([, max]) => bytes <= max)?.[0] ?? ">10MB";

/**
 * Scans up to `limit` rows after `cursor` (row id order). One object is held in
 * memory at a time. Returns { report, cursor, done }; `cursor` stays internal.
 */
export async function scan(supabase, options = {}) {
  const { download = false, includeSuperseded = false, cursor = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = options;
  const limit = Math.min(options.limit ?? DEFAULTS.limit, HARD_LIMIT_PER_RUN);
  const pauseMs = options.pauseMs ?? DEFAULTS.pauseMs;
  const maxBytesPerRun = options.maxBytesPerRun ?? DEFAULTS.maxBytesPerRun;
  const maxFileBytes = options.maxFileBytes ?? DEFAULTS.maxFileBytes;

  let query = supabase
    .from("applicant_documents")
    .select("id, document_type, storage_path, original_filename, mime_type, file_size, status")
    .order("id", { ascending: true })
    .limit(limit);
  if (cursor) query = query.gt("id", cursor);
  if (!includeSuperseded) query = query.neq("status", "superseded");
  const { data: rows, error } = await query;
  if (error) throw new Error(`row query failed (${error.code ?? "unknown"})`);

  const report = {
    rowsInBatch: rows.length,
    downloaded: 0,
    stoppedEarlyByByteBudget: false,
    byMime: {},
    verdicts: {},
    rejectionReasons: {},
    byDocumentTypeRejected: {},
    sizeBuckets: {},
    sizeMismatch: 0,
    objectMissingOrUnreadable: 0,
    skippedOversize: 0,
    unsafeStoredFilename: 0,
    imagesAbovePixelLimit: 0,
    pixelLimitMegapixels: MAX_IMAGE_PIXELS / 1_000_000,
  };
  let nextCursor = cursor;
  let bytesRead = 0;

  for (const row of rows) {
    bump(report.byMime, row.mime_type);
    bump(report.sizeBuckets, sizeBucket(Number(row.file_size)));
    if (safeDocumentFilename(row.original_filename, row.mime_type) !== row.original_filename) report.unsafeStoredFilename += 1;

    if (download) {
      if (Number(row.file_size) > maxFileBytes) {
        report.skippedOversize += 1;
      } else {
        if (bytesRead + Number(row.file_size) > maxBytesPerRun) {
          report.stoppedEarlyByByteBudget = true;
          break; // cursor stays before this row; the next run continues here
        }
        const { data: blob, error: downloadError } = await supabase.storage.from(BUCKET).download(row.storage_path);
        if (downloadError || !blob) {
          report.objectMissingOrUnreadable += 1;
        } else {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          bytesRead += bytes.byteLength;
          report.downloaded += 1;
          if (bytes.byteLength !== Number(row.file_size)) report.sizeMismatch += 1;
          const result = inspectUploadContent(bytes, row.mime_type);
          bump(report.verdicts, result.ok ? "ok" : "rejected");
          if (!result.ok) {
            bump(report.rejectionReasons, result.reason);
            bump(report.byDocumentTypeRejected, row.document_type);
            if (result.reason === "image_too_large") report.imagesAbovePixelLimit += 1;
          }
        }
        await sleep(pauseMs);
      }
    }
    nextCursor = row.id;
  }

  const done = rows.length < limit && !report.stoppedEarlyByByteBudget;
  return { report: { ...report, bytesRead }, cursor: nextCursor, done };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "confirm-host": { type: "string" },
      download: { type: "boolean", default: false },
      limit: { type: "string" },
      "pause-ms": { type: "string" },
      "max-bytes": { type: "string" },
      "include-superseded": { type: "boolean", default: false },
      "cursor-file": { type: "string", default: ".sec-01-v3-scan-cursor" },
      reset: { type: "boolean", default: false },
    },
  });
  const url = (process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const key = (process.env.SUPABASE_SECRET_KEY || "").trim();
  if (!url || !key) throw new Error("SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY are required");
  const host = new URL(url).host;
  if (values["confirm-host"] !== host) {
    throw new Error(`refusing to run: --confirm-host must equal the target host exactly (target is ${host})`);
  }

  let cursor = null;
  if (!values.reset) cursor = (await readFile(values["cursor-file"], "utf8").catch(() => "")).trim() || null;

  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const { report, cursor: next, done } = await scan(supabase, {
    download: values.download,
    includeSuperseded: values["include-superseded"],
    cursor,
    limit: values.limit ? Number(values.limit) : undefined,
    pauseMs: values["pause-ms"] ? Number(values["pause-ms"]) : undefined,
    maxBytesPerRun: values["max-bytes"] ? Number(values["max-bytes"]) : undefined,
  });

  if (values.download) await writeFile(values["cursor-file"], next ?? "", { mode: 0o600 });
  console.log(JSON.stringify({ mode: values.download ? "scan" : "dry-run (nothing downloaded)", complete: done, ...report }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`scan aborted: ${error.message}`);
    process.exit(1);
  });
}
