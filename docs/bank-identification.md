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
  IBAN that is already stored (used after a staff correction); it persists
  nothing and returns NULL if the identification does not match the stored IBAN.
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
  IBAN, Bankname, BIC. **Lohn** (`components/lohn/lohn-applicant-profile.tsx`,
  new Bank card): the same four rows; the card also needed holder and IBAN, which
  `lohn_get_applicant_profile` never returned, hence `lohn_get_applicant_bank`. The
  card sits with the other non-exported data ("Weitere Angaben aus PowerPeople");
  the IBAN row next to what Zvoove receives stays in the "Bankverbindung" comparison.
* **No new permissions.** Who may change the bank section is exactly what it was:
  Office before the export to Zvoove, Lohn after it, decided inside
  `staff_update_applicant_profile` for every section. Lohn already corrects the
  IBAN (and the account holder) through Bearbeiten in the "Bankverbindung"
  comparison card, which exists only for exported applicants and only offers the
  button when the staff edit state allows it. The new Lohn "Bank" card is
  read-only on purpose - a second Bearbeiten for the same section would
  duplicate that one - and re-renders with the corrected values and the
  re-identified bank after every save. Office after the export and Lohn before it
  are refused by the database as before.
* **Re-identification after a correction.** `saveStaffSection` (lib/staff-edit)
  calls `set_bank_identification` with the identification derived on the server
  after a *saved* correction that changed the IBAN. The database has already
  cleared the old identification in the correction's own statement, so a
  failure here can leave "not identified" (and the live fallback shows the
  bank), never a stale bank.
* **Audit.** The Änderungsverlauf is unchanged: it records the holder/IBAN
  change (IBAN masked) and nothing about the derived bank. The identification
  is a function of the IBAN, not an independent edit, and
  `set_bank_identification` writes no history event. Complete IBANs are never
  logged; the new code logs error codes only.

## Zvoove

Unchanged. The export still sends the IBAN (normalized and validated by the
export) and passes `bankKey` through from Zvoove's own value. No bank name, BIC
or Bankleitzahl is added to any request; that needs verified Zvoove API
documentation and a separate approval. `tests/unit/zvoove/outbound/bank-identification-not-exported.test.ts`
pins this (no identification column in the export read, request schemas
unchanged, nothing under `lib/zvoove` references the bank directory).

## Submission snapshots (EIN-01B, merged as PR #104)

EIN-01B builds an immutable snapshot of the profile at submission
(`internal_build_submission_snapshot`) from a versioned, hash-pinned form catalog
(`lib/onboarding/form-catalog.ts`, version `2026-10-26-v1`) whose fields name
their source column. The builder reads the profile row and takes **only the
columns the catalog names**, so the BANK-02 columns are not part of any snapshot
today, and nothing about them can leak into one by accident. BANK-02 is
compatible with it as follows:

* The persisted identification is bound to the stored IBAN in the same row, so
  the snapshot builder, reading the locked profile row at submission, will see a
  bank name and BIC that belong to the submitted IBAN, or none.
* To record the bank in the evidence, add `bank.bank_name`, `bank.bic` (and
  optionally `bank.bank_directory_version`, `bank.bank_lookup_status`) as fields
  of a **new catalog version**, sourced from `applicant_profiles.bank_name`,
  `.bic`, ... The catalog is immutable and hash-pinned, so this is a new
  version, not an edit of `2026-10-26-v1`. BANK-02 deliberately does not change
  the catalog, the snapshot builder or `submit_applicant_onboarding`.
* The future Einreichungsnachweis PDF must print the values stored in the
  snapshot - the bank identification recorded at submission time - and must never
  recompute it from the current directory. `bank_directory_version` /
  `bank_identified_at` in the snapshot say which edition produced it.
* A draft saved before BANK-02 and never re-saved has no stored identification.
  The submit path should therefore persist the identification for the stored
  IBAN before the snapshot is built (for example by calling
  `set_bank_identification` with `identifyBankFromIban(iban)` in the submit
  action), so the evidence records what was shown rather than NULL.
* Migration order: this migration (20261025100000) only adds columns and
  functions and replaces `update_bank_details`; EIN-01B (20261026...) replaces
  `submit_applicant_onboarding`. They touch different objects.

## Deployment

* Migrate first, then deploy the application (as for the previous releases): the
  new application reads the identification columns and calls the new RPCs.
  The previous application keeps working on the migrated database.
* Quarterly: refresh the directory (see bank-directory.md) and deploy.
* No production migration, deployment or data change is part of this branch.
