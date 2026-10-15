# Submission evidence (EIN-01B / EIN-01C)

At the moment an applicant submits, the database records an **immutable snapshot** of what
was submitted: the questions as worded, the answers, the confirmations with their wording,
the documents at that time, the bank facts, and how the applicant came to be in the session
that submitted. The Einreichungsnachweis PDF (EIN-02, see `docs/submission-receipt.md`) is rendered
from that snapshot only; nothing is recomputed from live data.

| Ticket | What it added |
|---|---|
| EIN-01B (PR #104) | Versioned catalog registry, access events, immutable snapshots, canonical hash, five-argument RPC as a labelled wrapper, strict `submit_applicant_onboarding_v2` |
| EIN-01C | The applicant UI renders the catalog it submits against; the application calls the strict RPC; bank facts and their provenance in catalog `2026-10-26-v2`; missing bank identification of old drafts |

## What EIN-01B already guaranteed (reused, not rebuilt)

* The snapshot is built **inside the submit transaction**, from the rows locked there, never from
  browser JSON. Any error aborts the submission (fail-closed). Replays return before any
  evidence code; historical submissions never receive a snapshot.
* `snapshot_canonical` (text) is stored verbatim and hashed (SHA-256); `snapshot` (jsonb) is its
  CHECK-tied twin. UPDATE/DELETE/TRUNCATE are refused; deletion exists only as the guarded cascade
  of deleting the whole applicant.
* Catalog versions are immutable rows (`onboarding_form_versions`), hash-verified by a CHECK; the
  strict RPC refuses a version/hash pair that is not registered, a privacy version that does not
  belong to the catalog, and a session that is no longer the applicant's current one.
* Access events are append-only, written by fail-open triggers, each with a `basis`
  (`recorded_reference`, `inferred_shape`, `inferred_residual`, `none`). No IP or user agent is
  collected (until collection is activated by the database owner - see `docs/submission-network-evidence.md`).

## The gaps EIN-01C closed

| # | Gap before EIN-01C | Now |
|---|---|---|
| 1 | The Review page hard-coded the three confirmation texts in JSX; only a source-scanning test tied them to the catalog | The Review form renders the declarations **from the catalog** (`CURRENT_FORM_CATALOG`); a test fails if a second copy of the wording appears in the component |
| 2 | The submit action called the five-argument RPC: every real submission was `legacy_unconfirmed`, with no catalog or session binding | The action calls `submit_applicant_onboarding_v2` with the catalog hash and the verified session id: `confirmed` |
| 3 | A deployment between "Review page shown" and "Absenden" could record a catalog other than the one the applicant looked at | The page sends back the version and hash it was rendered for; the action compares it with the server's own catalog **after** the session check and refuses (`form_outdated`, "reload") before anything is written. The database re-checks the hash against the registry |
| 4 | Bank name/BIC (BANK-02) were in no snapshot | Catalog `2026-10-26-v2` records them as facts with provenance (below) |
| 5 | A draft saved before BANK-02 had an IBAN but no identification | Derived on the server before the snapshot, with origin `derived_at_submission` (below) |
| 6 | The Review page did not show the bank | Bank and BIC rows next to the masked IBAN |
| 7 | The snapshot builder rendered `timestamptz` with the session time zone | New field type `timestamp`, always the fixed UTC format |
| 8 | Bank information could change between rendering the Review page and submitting it (IBAN corrected in another tab; a newer directory edition for a draft whose bank is derived) and the new state would be recorded next to a confirmation given for the old | The page fingerprints what it showed; the strict RPC re-checks the stored state under the profile row lock and refuses (`review_outdated`) before the snapshot is built (below) |

## Catalog versioning

* `2026-10-26-v1` is **frozen** (legacy-bound: the wording of the first deployed application and the
  only version the five-argument RPC can record). Its seed migration and pinned hash never change.
* `2026-10-26-v2` = v1 + the eight bank facts directly after the IBAN. Everything else is
  byte-identical to v1 (tests: `form-catalog.test.ts`). Declarations are the same text.
* A change of wording, options or applicability — or a new declaration — is a **new version**: new
  constant and catalog object in `lib/onboarding/form-catalog.ts`, a generated seed migration
  (`UPDATE_FORM_CATALOG_SEED=1 npx vitest run tests/unit/onboarding/form-catalog-seed.test.ts`), a
  pinned hash in the unit test. Never an edit of a released version.
* The hash is SHA-256 over the canonical JSON (`lib/utils/canonical-json.ts`) and is verified by the
  database itself (CHECK) as well as by the strict RPC.

### Declaration wording and approval

No declaration was added, removed or reworded. The three texts are exactly those the deployed
application already shows (they were moved into the catalog by EIN-01B and are now *rendered* from
it). Because nothing legal changed, no new approval is needed. **Any** future change of these texts
or any new declaration requires explicit approval of the final wording *before* a new catalog
version is created; this repository contains no draft wording for such a change.
"Datenschutz" remains the heading of the privacy confirmation, not a fourth confirmation.

## Bank facts in the snapshot (catalog v2)

| Field | Applies when | Meaning |
|---|---|---|
| `bank.lookup_status` | always (a recorded fact) | `identified` / `not_found` / `not_applicable`; absent = **not recorded** |
| `bank.bank_code`, `bank.bank_name`, `bank.bic` | status = identified | copied; a BIC the directory does not publish reads "Nicht veröffentlicht" |
| `bank.lookup_source`, `bank.directory_version`, `bank.identified_at` | status recorded | source, Bundesbank edition, time of the identification |
| `bank.identification_origin` | status recorded | `applicant_step` ("Beim Speichern der Bankangaben ermittelt"), `derived_at_submission` ("Bei der Einreichung aus der gespeicherten IBAN ermittelt"), or not recorded ("nicht erfasst") |

Rules: values are **copied from the stored identification of the submitted IBAN**; the builder never
looks a bank up; a pair that does not describe the IBAN reads "not recorded"; nothing is invented;
a missing identification never blocks a submission; the origin states how the identification came
to be and never that the applicant saw or read it; historical snapshots are never recalculated and a
newer directory edition never changes a stored snapshot.

### Old drafts (IBAN saved before BANK-02)

`ensureBankIdentification` runs immediately before the strict RPC. It reads the stored IBAN and
status (service role, server only); if no identification is stored it derives one from the
Bundesbank directory and stores it through `derive_missing_bank_identification`:

| Situation | Result |
|---|---|
| Identification already stored | untouched (never replaced, never refreshed with a newer edition) |
| IBAN corrected between read and write | the database compares with the IBAN stored *now* under the profile row lock; a stale result writes nothing |
| Applicant no longer in progress | untouched |
| Directory has no entry / foreign IBAN | `not_found` / `not_applicable` is stored |
| Anything fails (read, RPC, exception) | logged by error code only; the submission continues and the snapshot records "not recorded" |

## Bank information that changes after the Review page was rendered

The Review page shows holder, masked IBAN, bank and BIC. For a draft saved before BANK-02 the bank is
derived live; the submission derives it again. Everything can move between the two moments, so the
server fingerprints what it showed and the database checks it atomically with the snapshot:

* `ReviewDraft.reviewedBank` = two SHA-256 fingerprints (hashes only; no IBAN, name or BIC reaches the
  browser through them): `accountSha256` over holder + IBAN as stored, `bankSha256` over lookup status +
  bank name + BIC as shown (`effectiveBankFacts`: the stored identification when it describes the IBAN,
  else derived live). Serialisation: `<UTF-8 byte length>:<value>` per value, `~` for missing, joined by
  `|` (`lib/applicants/review-fingerprint.ts` = `public.internal_review_fingerprint`; a test compares
  both implementations on awkward values: umlauts, emoji, NULL, empty, separators).
* The browser echoes them with "Absenden". `submit_applicant_onboarding_v2` (10 arguments, the two new
  ones optional) takes the profile row lock, recomputes both from the stored row and refuses with
  `P0003` / `review_outdated` if they differ - before anything is written. The lock is held until commit,
  so the compared state is the state the snapshot is built from.
* Only an applicant still in progress is checked (a replay stays idempotent).
* The bank fingerprint is compared only when an identification is **stored**. When none could be derived
  the snapshot records "not recorded" and claims nothing, so an unavailable identification never blocks a
  valid submission.
* The directory *edition* is deliberately not part of what was shown: the same facts from another edition
  are the same information, and the snapshot records the edition actually stored. Different facts are a
  change and are refused; the reloaded page shows them and the applicant confirms again.
* The refusal reloads the page (`form_outdated`-style): the applicant sees the current bank and submits.
* The labels of the provenance describe how an identification came to be; they never say the applicant
  read it: "Bank erkannt", "Beim Speichern der Bankangaben ermittelt", "Bei der Einreichung aus der
  gespeicherten IBAN ermittelt".

## Submission consistency guarantees

1. Only the applicant's own record can be submitted: identity comes from the resume-token cookie plus
   the URL id; the database additionally requires the URL id to be the applicant's *current* session.
2. One consistent state: the snapshot is built from rows locked in the submit transaction.
3. The catalog version the applicant saw is the version recorded (page → action → database checks above).
4. No silent version switch: the version is chosen by the strict call and checked against the registry; a
   replay never re-snapshots.
5. Concurrent submissions: the profile row lock serializes them; `unique(applicant_id)` is the backstop.
6. Idempotent replays; immutable evidence; existing completed submissions and the five-argument RPC
   stay valid (`legacy_unconfirmed`, catalog v1).
7. No security-sensitive decision moves into the browser: the catalog hash and version the browser
   returns are only *compared*, never forwarded; the session id and every evidence value come from the server.

## Rollout

Migrate first, then deploy the application (as for the previous releases). The migrations are additive
and forward-only: `20261027090000` (bank origin + `derive_missing_bank_identification`),
`20261027091000` (builder support), `20261027092000` (catalog v2 seed) and `20261028090000` (the
reviewed-bank guard: `internal_review_fingerprint`, and `submit_applicant_onboarding_v2` replaced by its
10-argument form - the 8-argument form has no caller but the EIN-01C application). The previous application build
keeps working on the migrated database (five-argument RPC, v1 evidence). The new application requires
the migrations (it calls `submit_applicant_onboarding_v2` with catalog `2026-10-26-v2`). The upgrade test
`tests/upgrade/ein-01c-bank-evidence/run.sh <local db container>` runs against a *local* database at the
previous schema.
