// Builds lib/data/german-bank-directory.json from the Deutsche Bundesbank's
// Bankleitzahlendatei (CSV edition).
//
//   node scripts/bank-directory/build-directory.mjs \
//     --csv <path to blz-aktuell-csv-data.csv> \
//     --valid-from 2026-09-07 --valid-until 2026-12-06 \
//     --retrieved 2026-10-13 [--out lib/data/german-bank-directory.json]
//
// The official file, its field semantics and how it is refreshed are
// documented in docs/bank-directory.md. Nothing here invents or "improves"
// data: every bank name and BIC is copied verbatim from the Bundesbank
// record that the Bundesbank itself marks as the payment-relevant one
// (field 2 "Merkmal" = 1). The only transformation is the character-set
// conversion (ISO-8859-1 -> UTF-8), which is lossless, and the dropping of
// fields this application does not use.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const BLZ_HEADER = [
  "Bankleitzahl",
  "Merkmal",
  "Bezeichnung",
  "PLZ",
  "Ort",
  "Kurzbezeichnung",
  "PAN",
  "BIC",
  "Prüfzifferberechnungsmethode",
  "Datensatznummer",
  "Änderungskennzeichen",
  "Bankleitzahllöschung",
  "Nachfolge-Bankleitzahl",
];

export const SOURCE_PAGE =
  "https://www.bundesbank.de/de/aufgaben/unbarer-zahlungsverkehr/serviceangebot/bankleitzahlen/download-bankleitzahlen-602592";
export const SOURCE_FILE = "blz-aktuell-csv-data.csv";
export const ATTRIBUTION = "Quelle: Deutsche Bundesbank";

const BIC_PATTERN = /^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;
const MIN_PRIMARY_RECORDS = 3000; // the real file has ~3,500; far fewer means a truncated or wrong file

/** Minimal RFC 4180 reader for the Bundesbank CSV (";" separated, optional double quotes). */
/** @param {string} text */
export function parseCsv(text) {
  /** @type {string[][]} */
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ";") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Validates the official file's structure and returns the payment-relevant
 * records. Throws with a precise message on anything unexpected, so a changed
 * or damaged file can never be turned into a directory silently.
 */
/** @param {Buffer | Uint8Array} buffer */
export function parseBlzCsv(buffer) {
  const text = Buffer.from(buffer).toString("latin1"); // ISO-8859-1, lossless
  const rows = parseCsv(text);
  const [header, ...data] = rows;
  if (!header || header.length !== BLZ_HEADER.length || header.some((h, i) => h !== BLZ_HEADER[i])) {
    throw new Error("Unexpected header: this is not the Bundesbank Bankleitzahlendatei (CSV) in the expected layout");
  }

  const primary = new Map();
  const secondaryCodes = new Set();
  let secondaryRecords = 0;
  let deletedPrimary = [];

  data.forEach((fields, index) => {
    const line = index + 2;
    if (fields.length !== BLZ_HEADER.length) throw new Error(`Line ${line}: expected ${BLZ_HEADER.length} fields, found ${fields.length}`);
    const [code, merkmal, name, , , , , bic, , , change] = fields;
    if (!/^[0-9]{8}$/.test(code)) throw new Error(`Line ${line}: invalid Bankleitzahl`);
    if (merkmal !== "1" && merkmal !== "2") throw new Error(`Line ${line}: invalid Merkmal`);
    if (!["A", "M", "U", "D"].includes(change)) throw new Error(`Line ${line}: invalid Änderungskennzeichen`);
    if (merkmal === "2") {
      secondaryRecords += 1;
      secondaryCodes.add(code);
      return;
    }
    if (primary.has(code)) throw new Error(`Line ${line}: more than one Merkmal 1 record for Bankleitzahl ${code}`);
    if (name.trim() === "") throw new Error(`Line ${line}: empty Bezeichnung`);
    if (bic !== "" && !BIC_PATTERN.test(bic)) throw new Error(`Line ${line}: invalid BIC format`);
    primary.set(code, { name, bic: bic === "" ? null : bic, change });
    if (change === "D") deletedPrimary.push(code);
  });

  for (const code of secondaryCodes) {
    if (!primary.has(code)) throw new Error(`Bankleitzahl ${code} has Merkmal 2 records but no Merkmal 1 record`);
  }
  if (primary.size < MIN_PRIMARY_RECORDS) throw new Error(`Only ${primary.size} payment-relevant records: file looks truncated`);

  return { primary, secondaryRecords, deletedPrimary: deletedPrimary.sort() };
}

/**
 * Builds the committed directory object. Records the Bundesbank marks as
 * deleted at this validity date (Änderungskennzeichen "D", Merkmal 1) are not
 * to be used for payments from that date on, so they are left out of `banks`
 * and listed under `meta.deletedAtThisDate` for transparency.
 */
/**
 * @param {Buffer | Uint8Array} buffer
 * @param {{ validFrom?: string, validUntil?: string, retrieved?: string }} options
 */
export function buildDirectory(buffer, { validFrom, validUntil, retrieved }) {
  for (const [label, value] of [["valid-from", validFrom], ["valid-until", validUntil], ["retrieved", retrieved]]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) throw new Error(`--${label} must be YYYY-MM-DD`);
  }
  if (validFrom >= validUntil) throw new Error("--valid-from must be before --valid-until");

  const { primary, secondaryRecords, deletedPrimary } = parseBlzCsv(buffer);
  /** @type {Record<string, [string, string | null]>} */
  const banks = {};
  for (const code of [...primary.keys()].sort()) {
    const { name, bic, change } = primary.get(code);
    if (change === "D") continue;
    banks[code] = [name, bic];
  }

  return {
    meta: {
      source: "Deutsche Bundesbank, Bankleitzahlendatei",
      attribution: ATTRIBUTION,
      sourcePage: SOURCE_PAGE,
      sourceFile: SOURCE_FILE,
      sourceSha256: createHash("sha256").update(buffer).digest("hex"),
      validFrom,
      validUntil,
      retrievedAt: retrieved,
      note: "Bank name (field 3) and BIC (field 8) of the Merkmal-1 record per Bankleitzahl, copied verbatim; ISO-8859-1 converted to UTF-8. Regenerate with scripts/bank-directory/build-directory.mjs.",
      recordCount: Object.keys(banks).length,
      withoutBic: Object.values(banks).filter(([, bic]) => bic === null).length,
      secondaryRecordsIgnored: secondaryRecords,
      deletedAtThisDate: deletedPrimary,
    },
    banks,
  };
}

export function serializeDirectory(directory) {
  // One bank per line keeps the committed file reviewable and diffs small.
  const lines = Object.entries(directory.banks).map(([code, entry]) => `    ${JSON.stringify(code)}: ${JSON.stringify(entry)}`);
  return `{\n  "meta": ${JSON.stringify(directory.meta, null, 2).replace(/\n/g, "\n  ")},\n  "banks": {\n${lines.join(",\n")}\n  }\n}\n`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--")) throw new Error(`Unexpected argument ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.csv) throw new Error("--csv <path> is required");
  const buffer = readFileSync(args.csv);
  const directory = buildDirectory(buffer, {
    validFrom: args["valid-from"],
    validUntil: args["valid-until"],
    retrieved: args.retrieved,
  });
  const out = args.out ?? "lib/data/german-bank-directory.json";
  writeFileSync(out, serializeDirectory(directory));
  const { recordCount, withoutBic, deletedAtThisDate } = directory.meta;
  console.log(`${out}: ${recordCount} banks (${withoutBic} without BIC; ${deletedAtThisDate.length} deletions excluded), valid ${args["valid-from"]}..${args["valid-until"]}`);
}
