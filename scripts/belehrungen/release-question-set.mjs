#!/usr/bin/env node
// Releases a reviewed questionnaire version (belehrung_release_question_set).
//
//   node scripts/belehrungen/release-question-set.mjs \
//     --file content/belehrungen/question-sets/sicherheit.v2.json [--execute]
//
// WITHOUT --execute nothing is sent: the file is validated and summarized.
// With --execute the database validates again and, in one transaction,
// retires the current set of that training and releases this one.
//
// Repeatable: running it again with the same file reports "unchanged" and
// changes nothing. A different content under an existing version, the same
// content under another version, or a version that is not newer than every
// existing one is refused by the database. Released sets are never edited or
// deleted; stages that already pinned an older set keep it.
//
// Environment (same names as the app): SUPABASE_INTERNAL_URL (or
// NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY. Run it on the server
// against the loopback gateway, like register-video.mjs.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { correctLetters, validateQuestionSetContent } from "./question-set-content.mjs";

const { values } = parseArgs({
  options: { file: { type: "string" }, execute: { type: "boolean", default: false } },
});

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

if (!values.file) fail("--file is required");

let doc;
try {
  doc = JSON.parse(await readFile(values.file, "utf8"));
} catch (error) {
  fail(`could not read ${values.file}: ${error instanceof Error ? error.message : "unknown error"}`);
}

const problems = validateQuestionSetContent(doc);
if (problems.length > 0) fail(`invalid content:\n  - ${problems.join("\n  - ")}`);

console.log({
  training: doc.training,
  version: doc.version,
  format: doc.format,
  questions: doc.questions.length,
  correctAnswers: correctLetters(doc).join(", "),
});

if (!values.execute) {
  console.log("dry run: nothing sent (pass --execute to release)");
  process.exit(0);
}

const url = process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) fail("SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY are required");

const supabase = createClient(url, key, { auth: { persistSession: false } });
const { data, error } = await supabase.rpc("belehrung_release_question_set", {
  p_training: doc.training,
  p_version: doc.version,
  p_format: doc.format,
  p_questions: doc.questions,
});
if (error) fail(`release refused (${error.code ?? "error"}): ${error.message}`);

console.log(
  data.outcome === "unchanged"
    ? `unchanged: ${doc.training} version ${data.version} already exists with this exact content (${data.status})`
    : `released ${doc.training} questionnaire version ${data.version}`,
);
