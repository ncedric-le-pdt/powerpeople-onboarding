# Bank identification (BANK-02)

For a German IBAN the application identifies the bank (name and BIC) from the
eight-digit Bankleitzahl, shows it to the applicant before the bank step is
saved, stores it with the IBAN, and shows it to Office and Lohn next to the
account holder and the IBAN. The directory is the Deutsche Bundesbank's
Bankleitzahlendatei; source, terms of use and the refresh procedure are in
[bank-directory.md](bank-directory.md).

## Behavior

| IBAN | Result | Shown as |
|---|---|---|
| valid, German (`DE`, 22 characters), Bankleitzahl in the directory | `identified` | bank name, BIC ("Nicht veröffentlicht" when the Bundesbank publishes none) |
| valid, German, Bankleitzahl not in the directory (or a `DE` IBAN of another length) | `not_found` | "Bank nicht automatisch erkannt" |
| valid, any other country | `not_applicable` | applicant: "Für diese IBAN wird die Bank nicht automatisch ermittelt."; staff: "Nicht ermittelt (nur für deutsche IBANs)" |
| missing or invalid | nothing | applicant: nothing; staff: "–" |

An unknown bank or a foreign IBAN never blocks saving; the existing IBAN
validation (ISO 13616 length range and mod-97, `lib/utils/iban.ts`) is unchanged.
Nothing is ever guessed: no directory record, no bank name; no published BIC,
no BIC.

## Applicant bank step

* `components/onboarding/use-bank-identification.ts` derives the display from
  the IBAN currently in the field on every render, so a result for a previous
  IBAN cannot be shown for another one. It asks the server only for a
  Bankleitzahl it has not seen yet (`lookupBankAction`, 8 digits, never the
  account number or the full IBAN) and remembers answers per Bankleitzahl.
  A failed lookup shows a neutral message and is not retried in a loop.
* Bank name and BIC are read-only results (`BankIdentificationNotice`), not
  form fields. The page seeds the form with the stored identification so a saved
  IBAN shows its bank without a request.
* **The browser's display is guidance only.** `saveBankDetailsAction` takes the
  four form values, derives the identification again on the server from the
  validated IBAN (`identifyBankFromIban`) and passes it to the database in the
  same RPC. Bank metadata sent by a browser is dropped by the schema and never
  read.
* `lookupBankAction` requires the verified applicant session (resume token
  cookie), like every other applicant action.

## Persistence (migration `20261025100000_bank_identification.sql`)

`applicant_profiles` gains seven nullable columns: `bank_code`, `bank_name`,
`bic`, `bank_lookup_status` (`identified` / `not_found` / `not_applicable`),
`bank_lookup_source` (`bundesbank_blz`), `bank_directory_version` (the validity
date of the Bundesbank edition used), `bank_identified_at`.

* A CHECK keeps the row self-consistent: all NULL, or one complete record.
* **Binding to the IBAN.** A `BEFORE INSERT OR UPDATE` trigger
  (`internal_applicant_profiles_bank_binding`) clears the identification in the
  same statement whenever it no longer describes the IBAN stored in that row
  (another Bankleitzahl, another country, no IBAN, an unknown status). No writer
  - the applicant step, a staff correction, a future code path - can leave an old
  bank next to a new IBAN. An IBAN change within the same Bankleitzahl keeps the
  identification, because that is exactly what it was derived from.
* `update_bank_details` takes optional identification parameters and writes
  them with the IBAN in one `UPDATE`. Callers that pass none (an application
  build from before this migration) store none, so the old build keeps working.
* `set_bank_identification(applicant, ...)` stores an identification for the
  IBAN that is already stored - for a row that was never identified (a draft saved
  before BANK-02), for example before a submission snapshot is taken. It locks the
  row, checks that the identification describes the IBAN **currently** stored, and
  otherwise writes nothing at all (returns NULL) - a late or stale result can
  neither be stored nor wipe a valid identification.
* `internal_bank_identification_describes_iban` is the single definition of "this
  identification describes this IBAN"; the trigger and `set_bank_identification`
  both use it.
* `office_get_applicant_bank` and `lohn_get_applicant_bank` are read-only and
  copy the exact access checks of the existing Office (branch) and Lohn
  (branch + exported population) RPCs. All new functions are `SECURITY DEFINER`,
  `search_path = ''`, executable by `service_role` only; the identification
  columns are readable by `service_role` only.
* The database cannot look the bank up itself (the directory is in the
  application), so it trusts its only callers - server-side code with the
  service role - for the *content* and enforces the *consistency with the IBAN*
  itself.

### Existing records

All existing rows keep NULL ("never determined"). Nothing is backfilled and no
data is rewritten. Office and Lohn identify such rows live from the stored IBAN
at display time (`resolveBankView`), and the identification is persisted the
next time the IBAN is saved. The Zvoove export is untouched.

## Office and Lohn

* **Office** (`components/office/applicant-bank-section.tsx`): Kontoinhaber,
  IBAN, Bankname, BIC.
* **Lohn has ONE banking section: the existing "Bankverbindung" comparison card**
  (`components/lohn/lohn-cross-check.tsx`, fed by `lib/lohn/cross-check.ts`). It
  lists Kontoinhaber, IBAN, Bankname and BIC. The IBAN row keeps comparing
  PowerPeople with what the export sends; the other three rows are informational
  and marked "Wird nicht an Zvoove übertragen." (the export never writes them).
  The IBAN appears in exactly one row of the page. The holder and the bank come
  from `lohn_get_applicant_bank` (`lohn_get_applicant_profile` never returned
  them) through `getLohnApplicantBank` / `toCrossCheckBank`; if that read fails
  the card is exactly what it was before.
* **No new permissions.** Who may change the bank section is exactly what it was:
  Office before the export to Zvoove, Lohn after it, decided inside
  `staff_update_applicant_profile` for every section. Lohn corrects holder and IBAN
  through the existing Bearbeiten of the Bankverbindung card, which exists only for
  exported applicants and only offers the button when the staff edit state allows
  it. Office after the export and Lohn before it are refused by the database.
* **Audit.** The Änderungsverlauf is unchanged: it records the holder/IBAN change
  (IBAN masked) and nothing about the derived bank. The identification is a
  function of the IBAN, not an independent edit. Complete IBANs are never logged;
  the new code logs error codes only.

## Correction atomicity, concurrency and stale results

A staff correction of the IBAN is **one database transaction**:
`saveStaffSection` sends the corrected values together with the identification the
server derived from the new IBAN in a single call of `staff_update_applicant_profile`
(five optional trailing parameters; the six-argument form still works).

Inside that function, in this order: authorization and lifecycle
(`internal_staff_authorize`, `internal_staff_edit_block_reason`), version check,
validation, the holder/IBAN `UPDATE` (the binding trigger clears the identification
of the old IBAN in that statement), and only for an IBAN that really changes the
identification `UPDATE`, then the audit event. Consequences:

| Scenario | Result |
|---|---|
| Unauthorized actor, Office after the export, Lohn before it, another branch | refused before anything is written; IBAN, holder, identification and history unchanged |
| Invalid IBAN or holder (`P0004`) | whole transaction rolled back; nothing half-saved |
| Stale form (version conflict) | `conflict` before any write; identification untouched |
| Two corrections at the same time | the profile row lock serializes them; one is saved, the other is a `conflict`; the stored identification belongs to the winner's IBAN |
| Identification that does not describe the new IBAN | dropped by the binding trigger; the IBAN is saved without identification |
| Identification that cannot be stored (violates the table checks) | that sub-block is rolled back on its own; the correction is saved without identification - it never blocks a valid IBAN |
| Bank cannot be identified (unknown Bankleitzahl, foreign IBAN) | saved as `not_found` / `not_applicable` |
| Application build from before BANK-02 (six-argument call, or no identification) | IBAN corrected; identification cleared by the trigger; never the old bank |
| Connection lost during the call | the transaction is rolled back by the database; the application reports a generic error |
| Holder-only correction, or no change | identification left exactly as it is (same timestamp) |

The stored identification can never belong to a different IBAN, whichever
statement writes the IBAN; `tests/integration/database/bank-identification.test.ts`
proves each row above.

## Zvoove

Unchanged. The export still sends the IBAN (normalized and validated by the
export) and passes `bankKey` through from Zvoove's own value. No bank name, BIC
or Bankleitzahl is added to any request; that needs verified Zvoove API
documentation and a separate approval. `tests/unit/zvoove/outbound/bank-identification-not-exported.test.ts`
pins this (no identification column in the export read, request schemas
unchanged, nothing under `lib/zvoove` references the bank directory).

## Submission evidence (EIN-01B merged; EIN-01C follow-up)

EIN-01B (PR #104) builds an immutable snapshot of the profile at submission
(`internal_build_submission_snapshot`) from a versioned, hash-pinned form catalog
(`lib/onboarding/form-catalog.ts`, version `2026-10-26-v1`) whose fields name their
source column. The builder reads the profile row and takes **only the columns the
catalog names**, so the BANK-02 columns are in no snapshot today and cannot leak
into one by accident. BANK-02 deliberately changes neither the catalog, nor the
snapshot builder, nor `submit_applicant_onboarding`, nor any EIN-01B migration.

What the applicant is shown (bank name and BIC) is therefore **not yet part of the
submission evidence**. That is the EIN-01C follow-up. EIN-01C must:

1. **Represent what the applicant saw.** Add the bank fields as fields of a **new
   catalog version** (the catalog is immutable): `bank.bank_name`, `bank.bic`, plus
   `bank.bank_lookup_status` and `bank.bank_directory_version` (and the Bankleitzahl
   if useful), sourced from `applicant_profiles.bank_name`, `.bic`, ... .
2. **Bind them to the submitted IBAN.** The snapshot is built from the locked
   profile row, and the binding trigger guarantees the stored identification
   describes the IBAN in that same row, so the pair in the snapshot is consistent.
   EIN-01C should also assert it (for example by rejecting or nulling an
   identification that fails `internal_bank_identification_describes_iban`).
3. **Record availability explicitly.** `bank_lookup_status` already distinguishes
   `identified`, `not_found` (looked up, unknown) and `not_applicable` (foreign);
   NULL means *not recorded*. The snapshot must carry that status, never an empty
   string that cannot be told apart.
4. **Capture dataset version and source** (`bank_directory_version`,
   `bank_lookup_source`, `bank_identified_at`) next to the values.
5. **Never recompute history.** The snapshot stores the values; neither the
   snapshot builder nor the Einreichungsnachweis PDF may look the bank up again,
   and a newer Bundesbank edition must never change a stored snapshot.
6. **Legacy compatibility.** Snapshots created under catalog `2026-10-26-v1` have no
   bank fields and stay valid and unchanged; a renderer for the new version must
   treat the fields as absent for older versions (no bank lines on their PDF, not a
   recomputed bank).
7. **PDF.** The Einreichungsnachweis prints the immutable snapshot values only.

### An applicant who saved the IBAN before BANK-02 and submits without reopening the bank step

Such a draft has an IBAN but no stored identification (status NULL). The applicant
never saw a bank name, so none must be invented for the evidence, and the
submission must not be blocked. EIN-01C should handle it like this:

* At submission, before building the snapshot, call
  `set_bank_identification` with `identifyBankFromIban(iban)` computed on the
  server (it writes only if the identification describes the stored IBAN, so it
  is safe under concurrency). This identifies the bank the same way the Office
  would see it, records the directory edition used, and is a no-op for rows that
  already have an identification. If it fails or the bank is not found, continue.
* Record the true provenance: the snapshot then carries `bank_identified_at`
  *later than the applicant's last save of the bank step* and the directory
  edition, so the evidence does not claim the applicant saw the bank. If EIN-01C
  wants to distinguish "shown to the applicant" from "determined at submission",
  add a field for it (for example a boolean derived from
  `bank_identified_at` versus the bank step's save time) rather than silently
  implying it was displayed.
* A submission whose identification cannot be determined is stored with the status
  `not_found` or NULL ("not recorded") and still succeeds: a valid IBAN is never
  refused because the bank is unknown.
* Historical submissions made before BANK-02 are never touched.

Migration order: this migration (20261025100000) adds columns/functions and
replaces `update_bank_details` and `staff_update_applicant_profile`; EIN-01B
(20261026...) replaced `submit_applicant_onboarding`. They touch different objects.

## Deployment

* Migrate first, then deploy the application (as for the previous releases): the
  new application reads the identification columns and calls the new RPCs.
  The previous application keeps working on the migrated database.
* Quarterly: refresh the directory (see bank-directory.md) and deploy.
* No production migration, deployment or data change is part of this branch.
