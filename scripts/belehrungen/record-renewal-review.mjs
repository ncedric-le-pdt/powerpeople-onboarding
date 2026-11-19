#!/usr/bin/env node
// Records the review of the Belehrungen renewal interval (belehrung_record_renewal_review). See
// docs/belehrungen-renewal-review.md for the authorized production procedure.
//
//   node scripts/belehrungen/record-renewal-review.mjs                       # dry run: shows the state and the sentence
//   node scripts/belehrungen/record-renewal-review.mjs --execute --by "<name>" --statement "<the exact sentence>"
//
// WITHOUT --execute nothing is written: the script reads the settings and prints what it would confirm. The review
// time is the database clock at the moment of the call; there is no way to pass or change a timestamp. It records the
// review only; it does not enable any automation and does not change the interval.
//
// Environment (same names as the app): SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY.
// Run it on the server against the loopback gateway (http://127.0.0.1:8000).

import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";

const { values } = parseArgs({
  options: { execute: { type: "boolean", default: false }, by: { type: "string" }, statement: { type: "string" } },
});

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

const url = process.env.SUPABASE_INTERNAL_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
if (!url || !key) fail("SUPABASE_INTERNAL_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SECRET_KEY are required");
const supabase = createClient(url, key, { auth: { persistSession: false } });

const { data: settings, error: readError } = await supabase
  .from("belehrung_settings")
  .select("renewal_interval_months, renewal_interval_reviewed_at, automatic_renewal_enabled")
  .eq("singleton", true)
  .maybeSingle();
if (readError || !settings) fail(`could not read belehrung_settings (${readError?.code ?? "no row"})`);

const sentence = `Ich bestätige das Erneuerungsintervall von ${settings.renewal_interval_months} Monaten für Sicherheitsbelehrung und Folgebelehrung`;
console.log({
  renewalIntervalMonths: settings.renewal_interval_months,
  alreadyReviewedAt: settings.renewal_interval_reviewed_at,
  automaticRenewalEnabled: settings.automatic_renewal_enabled ?? "(column not present)",
  requiredSentence: sentence,
});

if (settings.renewal_interval_reviewed_at) {
  console.log("already reviewed: nothing to do (the original review time is never changed)");
  process.exit(0);
}
if (!values.execute) {
  console.log("dry run: nothing written (pass --execute --by <name> --statement <the sentence above> to record the review)");
  process.exit(0);
}
if (!values.by) fail("--by <name of the person confirming> is required");
if (!values.statement) fail("--statement <the exact sentence above> is required");

const { data, error } = await supabase.rpc("belehrung_record_renewal_review", {
  p_actor: values.by,
  p_interval_months: settings.renewal_interval_months,
  p_statement: values.statement,
});
if (error) fail(`not recorded (${error.code ?? "error"}): ${error.message}`);
console.log(data.outcome === "recorded" ? `recorded at ${data.reviewed_at}` : `already reviewed at ${data.reviewed_at}`);
