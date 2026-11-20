#!/usr/bin/env node
// Operator tool for the BEL-P9 policy of the Belehrungsnachweis upload to zvoove (Personalakte). It talks to the
// loopback app (app/api/internal/belehrung-pe-policy) and writes ONLY to PowerPeople's own audit table, never to
// zvoove. See docs/belehrungen-pe-export.md.
//
//   node scripts/belehrungen/pe-policy.mjs status
//   node scripts/belehrungen/pe-policy.mjs cutoff --at 2026-12-01T06:00:00Z --by "<name>" --statement "<sentence>"
//   node scripts/belehrungen/pe-policy.mjs destination --kind pe|si --category <Dokumentenart-Kürzel> --by "<name>" --statement "<sentence>"
//
// Without --statement, `cutoff` and `destination` print the exact sentence that has to be passed and write nothing.
// Environment: BELEHRUNGEN_PE_OPERATOR_SECRET (same value as in the app), optional PE_POLICY_BASE_URL
// (default http://127.0.0.1:3000).

import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    at: { type: "string" },
    category: { type: "string" },
    kind: { type: "string" },
    by: { type: "string" },
    statement: { type: "string" },
  },
});

const fail = (message) => {
  console.error(`error: ${message}`);
  process.exit(1);
};

const secret = process.env.BELEHRUNGEN_PE_OPERATOR_SECRET;
if (!secret) fail("BELEHRUNGEN_PE_OPERATOR_SECRET is required");
const base = (process.env.PE_POLICY_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const url = `${base}/api/internal/belehrung-pe-policy`;
const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };

function cutoffSentence(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) fail("--at must be an ISO timestamp");
  return `Ich setze den Go-Live-Stichtag für den Belehrungsnachweis auf ${d.toISOString().replace(/\.\d{3}Z$/, "Z")}`;
}
const destinationSentence = (kind, category) =>
  `Ich genehmige die Ablage des Belehrungsnachweises als Kontakt ${kind.toUpperCase()} in der zvoove-Dokumentenart ${category}`;

async function show(response) {
  const text = await response.text();
  console.log(response.status, text);
  if (!response.ok) process.exit(1);
}

const command = positionals[0];
if (command === "status") {
  await show(await fetch(url, { headers }));
} else if (command === "cutoff" || command === "destination") {
  const isCutoff = command === "cutoff";
  if (isCutoff && !values.at) fail("--at <ISO timestamp> is required");
  if (!isCutoff && !values.category) fail("--category is required");
  if (!isCutoff && values.kind !== "pe" && values.kind !== "si") fail("--kind must be pe or si");
  const sentence = isCutoff ? cutoffSentence(values.at) : destinationSentence(values.kind, values.category);
  if (!values.statement) {
    console.log(`required sentence (pass it with --statement and --by <name> to record):\n${sentence}`);
    process.exit(0);
  }
  if (!values.by) fail("--by <name> is required");
  const body = isCutoff
    ? { action: "set_cutoff", cutoff: values.at, by: values.by, statement: values.statement }
    : { action: "approve_destination", kind: values.kind, category: values.category, by: values.by, statement: values.statement };
  await show(await fetch(url, { method: "POST", headers, body: JSON.stringify(body) }));
} else {
  fail("usage: pe-policy.mjs status | cutoff --at <iso> ... | destination --kind pe|si --category <code> ...");
}
