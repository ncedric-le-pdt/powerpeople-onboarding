#!/usr/bin/env node
// READ-ONLY go-live preflight for Belehrungen. Changes nothing: no write,
// no upload, no email, no lock flip. Prints a go/no-go table; exit 0 = GO.
//
//   node --env-file=.env.production scripts/belehrungen/preflight.mjs \
//     --nginx-result /path/nginx-verify.txt
//
// nginx-verify.txt is the saved output of
//   sudo deploy/nginx/verify-belehrungen-log-redaction.sh https://<host> > nginx-verify.txt
// Environment: same names as the app (docs/belehrungen-portal.md).

import { readFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { checkEnv, checkLocks, checkNginx, checkQuestionSets, checkSchema, checkVideos, renderTable, verdict } from "./preflight-checks.mjs";

const { values } = parseArgs({ options: { "nginx-result": { type: "string" } } });

const results = [...checkEnv(process.env)];

let configSource = null;
try {
  configSource = await readFile(new URL("../../lib/belehrungen/config.ts", import.meta.url), "utf8");
} catch {
  /* reported by checkLocks */
}

const url = (process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
const key = (process.env.SUPABASE_SECRET_KEY || "").trim();
let settings = null;
if (url && key) {
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const read = async (table, columns) => {
    const { data, error } = await supabase.from(table).select(columns);
    return { table, ok: !error, code: error?.code, data: data ?? [] };
  };
  const [settingsRead, sets, videos, ...schema] = await Promise.all([
    read("belehrung_settings", "live_sending_enabled, automatic_invitations_enabled"),
    read("belehrung_question_sets", "training, version, status"),
    read("belehrung_videos", "training, version, status, sha256, subtitle_path, duration_seconds"),
    read("belehrung_cycles", "id").then((r) => ({ ...r, data: [] })),
    read("belehrung_invitation_sends", "id, status").then((r) => ({ ...r, data: [] })),
    read("belehrung_invitation_events", "id").then((r) => ({ ...r, data: [] })),
    read("belehrung_cycle_stages", "id").then((r) => ({ ...r, data: [] })),
    read("belehrung_submissions", "id").then((r) => ({ ...r, data: [] })),
  ]);
  settings = settingsRead.data[0] ?? null;
  results.push(...checkLocks(configSource, settings));
  results.push(checkSchema([settingsRead, sets, videos, ...schema]));
  results.push(...checkQuestionSets(sets.data));

  const objects = {};
  for (const training of ["sicherheit", "folgebelehrung"]) {
    const { data, error } = await supabase.storage.from("belehrung-videos").list(training, { limit: 1000 });
    if (!error) objects[training] = (data ?? []).map((o) => o.name);
  }
  results.push(...checkVideos(videos.data, objects));
} else {
  results.push(...checkLocks(configSource, null));
}

let nginxText = null;
let age = Infinity;
if (values["nginx-result"]) {
  try {
    nginxText = await readFile(values["nginx-result"], "utf8");
    age = Date.now() - (await stat(values["nginx-result"])).mtimeMs;
  } catch {
    /* reported as missing */
  }
}
results.push(checkNginx(nginxText, age));

console.log(renderTable(results));
process.exit(verdict(results) ? 0 : 1);
