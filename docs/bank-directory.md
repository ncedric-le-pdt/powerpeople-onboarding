# German bank directory (Bundesbank Bankleitzahlendatei)

BANK-02 identifies the bank behind a German IBAN from its eight-digit
Bankleitzahl (BLZ, characters 5-12 of the IBAN). The only data source is the
Deutsche Bundesbank's own Bankleitzahlendatei. This file records where the
vendored copy comes from, what may be done with it, and how to refresh it.

## Source

| | |
|---|---|
| Publisher | Deutsche Bundesbank |
| Page | https://www.bundesbank.de/de/aufgaben/unbarer-zahlungsverkehr/serviceangebot/bankleitzahlen/download-bankleitzahlen-602592 |
| File used | `blz-aktuell-csv-data.csv` (CSV, 13 fields, `;` separated, **ISO-8859-1** although the HTTP header says UTF-8) |
| Valid | 2026-09-07 to 2026-12-06 (the edition "gültig vom 07.09.2026 bis 06.12.2026") |
| Retrieved | 2026-10-13 |
| SHA-256 of the file | `e19ae0e1a0d8bd8d3b4cf588dc515193896540aa47a5330bd6629214f736d5cb` (1,848,612 bytes) |
| Description of the fields | Bundesbank "Merkblatt Bankleitzahlendatei" (Stand 20.12.2022), https://www.bundesbank.de/resource/blob/602848/e03b419f5fd0cab2e11187714702cabc/472B63F073F071307366337C94F8C870/merkblatt-bankleitzahlendatei-data.pdf |

The page offers the files for download without registration (a separate
registered download exists on the Bundesbank NExt platform for legal persons; it
is not needed). Editions are published quarterly.

## Usage conditions (verified 2026-10-13)

The Bundesbank's "Nutzungsbedingungen - Für den allgemeinen Gebrauch der
Website", section 4.1 ("Nutzung von allgemeinen Inhalten"), states that users
may, for personal **or business** use, store, pass on and reproduce information
created by the Bundesbank in physical or electronic form, provided that

* the information is **not altered or falsified**, and
* every such use carries the attribution **"Quelle: Deutsche Bundesbank"**.

How this repository complies:

* Bank names and BICs are copied **verbatim** from the Bundesbank record. The
  only transformations are the lossless character-set conversion
  (ISO-8859-1 to UTF-8) and the omission of fields that are not used (postal
  code, place, short name, PAN, check-digit method, record number, change
  flags). No value is edited, completed or "corrected".
* The attribution is part of the dataset (`meta.attribution`) and of this file.
* The data is used for the purpose it exists for: automated handling of
  payments (the Merkblatt: the file serves "ausschließlich der automatisierten
  Abwicklung des Zahlungsverkehrs"). Here: showing the bank of an account that
  payroll will pay.

The Bundesbank gives no warranty for the data. This summary is an engineering
reading of the published terms, not legal advice; if the dataset is ever shared
outside the company, have the terms checked again.

## What is taken from the file

Field numbers follow the Merkblatt.

* **Field 2 "Merkmal"**: `1` marks the one record per BLZ that is to be used in
  payments; `2` marks further branches of the same BLZ and "dienen nicht dem
  Zahlungsverkehr". Only Merkmal-1 records are used. The file contains exactly
  one per BLZ (verified; the build script fails otherwise).
* **Field 3 "Bezeichnung"** becomes the bank name; **field 8 "BIC"** the BIC.
  The Merkblatt: for payments only the BIC in the Merkmal-1 record is relevant.
* **Field 11 "Änderungskennzeichen" = `D`**: the record is deleted at this
  validity date and "ab dem Gültigkeitstermin ... nicht mehr zu verwenden".
  These BLZ are excluded from lookups (`meta.deletedAtThisDate`; currently 2).
* Two Merkmal-1 records have no BIC (`meta.withoutBic`). The application shows
  "Nicht veröffentlicht" and never substitutes a BIC.

Current edition: 3,505 usable banks (13,760 records in the file, 3,507 with
Merkmal 1, 2 of them deletions).

## Where the data lives

* `lib/data/german-bank-directory.json` - generated, committed. One bank per
  line: `"37040044": ["Commerzbank","COBADEFFXXX"]`, plus `meta` (source, validity,
  retrieval date, source SHA-256, counts, attribution).
* `lib/bank/directory.ts` - the only reader. `import "server-only"`: the
  directory (about 200 KB) is never shipped to the browser, and no lookup leaves
  the server process (no third-party service ever sees an IBAN).
* `scripts/bank-directory/build-directory.mjs` - the generator.

## Updating (every quarter)

New editions are valid from the Monday after the first Saturday of March, June,
September and December, and are published about three to four weeks earlier
(Merkblatt: by the 20th of February, May, August, November). The next edition
(valid from 2026-12-07) is announced for November 2026.

1. Download the CSV edition from the page above and note its validity dates.
2. `node scripts/bank-directory/build-directory.mjs --csv <file> --valid-from YYYY-MM-DD --valid-until YYYY-MM-DD --retrieved YYYY-MM-DD`
   The script refuses a file with an unexpected header, a wrong field count,
   a malformed BLZ/BIC, more than one Merkmal-1 record for a BLZ, a BLZ without a
   Merkmal-1 record, or fewer than 3,000 payment records.
3. Review the diff of `lib/data/german-bank-directory.json` (mergers and
   renamings show up as changed names; deletions as removed lines).
4. Update the "Valid", "Retrieved" and "SHA-256" rows above and the sample values
   in `tests/unit/bank/directory-dataset.test.ts` if a pinned bank changed.
5. Deploy the application as usual. Nothing in the database changes.

Stored identifications keep the edition they were determined with
(`bank_directory_version`); they are not rewritten when a new edition ships.
After the validity end date the application keeps using the vendored edition.

## Limits

* Only German IBANs (`DE`, 22 characters) are identified. For every other
  country there is no comparable free, authoritative directory; the application
  shows a neutral message and never invents a bank or BIC.
* A BLZ that is not in the file (new, or deleted at the last date) is shown as
  "Bank nicht automatisch erkannt". A valid IBAN is never rejected because the
  directory cannot identify it.
* A BIC is required for no SEPA payment inside the EEA any more; the directory
  answer is informational for the applicant and the staff.
