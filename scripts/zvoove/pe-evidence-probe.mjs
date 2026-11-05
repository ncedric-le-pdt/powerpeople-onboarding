#!/usr/bin/env node
// Read-only evidence probe for the Einreichungsnachweis (PE) destination. GET requests only: nothing
// is created, uploaded or changed. Prints counts and field NAMES only, never a value that could
// identify a person (no names, subjects, file names or document content).
//
//   ZVOOVE_API_KEY=... node scripts/zvoove/pe-evidence-probe.mjs candidate <candidateId>
//   ZVOOVE_API_KEY=... node scripts/zvoove/pe-evidence-probe.mjs employee <employeeId>
//
// candidate: tallies Kontakt types of a candidate that already has Kontakte (AE / IS / GB / PE ...).
//            "PE" in the tally is evidence that the tenant defines the Kontakt type.
// employee:  lists the field names of the employee document listing, to show whether any document
//            type / group / topic can be expressed for an employee file.
// Use a record the project owner names. Record the output in the PR that flips the verification
// constants in lib/zvoove/outbound/receipt-export-gate.ts.

const BASE_URL = "https://api.zvoove.cloud";
const [kind, id] = process.argv.slice(2);
const apiKey = process.env.ZVOOVE_API_KEY;

if (!apiKey || !/^(candidate|employee)$/.test(kind ?? "") || !/^\d{1,12}$/.test(id ?? "")) {
  console.error("usage: ZVOOVE_API_KEY=... node scripts/zvoove/pe-evidence-probe.mjs <candidate|employee> <numeric id>");
  process.exit(2);
}

const path =
  kind === "candidate"
    ? `/temp-staffing-de/v1/candidates/${id}/contacts`
    : `/temp-staffing-de/v5/employees/${id}/documents`;

const response = await fetch(`${BASE_URL}${path}`, {
  method: "GET",
  headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
});
console.log("http_status", response.status);
if (!response.ok) process.exit(1);

const body = await response.json();
const items = Array.isArray(body) ? body : [];
console.log("item_count", items.length);

if (kind === "candidate") {
  const tally = {};
  for (const item of items) {
    const type = typeof item?.contactTypeId === "string" ? item.contactTypeId : "(none)";
    tally[type] = (tally[type] ?? 0) + 1;
  }
  console.log("contact_type_tally", JSON.stringify(tally));
  console.log("has_PE_kontakt", "PE" in tally);
} else {
  const fields = new Set();
  for (const item of items) for (const key of Object.keys(item ?? {})) fields.add(key);
  console.log("document_field_names", JSON.stringify([...fields].sort()));
}
