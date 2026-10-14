# Einreichungsnachweis (EIN-02)

The Einreichungsnachweis is a PDF per submission that states what the applicant submitted: all answers
with their full values, the documents uploaded at that time, the three versioned declarations with the
recorded confirmations, the submission time and the technical evidence. It is rendered **only** from the
immutable submission snapshot (EIN-01B/C), stored once in private storage, shown to Office, handed to Lohn
through the existing export lifecycle, and (once the tenant mapping is verified) sent to Zvoove as part of
the existing Office-triggered document export. The applicant gets no copy.

## Pieces

| Piece | Where |
|---|---|
| Renderer `renderSubmissionReceipt(snapshot, meta)` | `lib/receipt/render.ts` (+ `pdf-writer.ts`, `format.ts`, `snapshot.ts`) |
| Generation, verified read, recovery sweep | `lib/receipt/receipt-service.ts` |
| Database model and RPCs | `supabase/migrations/20261029090000_submission_receipts.sql` |
| Office read / download / retry | `lib/office/submission-receipt-service.ts`, route `/office/applicants/[id]/receipt`, `components/office/receipt-document-row.tsx` |
| Lohn read / download | `lib/lohn/submission-receipt-service.ts`, route `/lohn/applicants/[id]/receipt`, `components/lohn/lohn-documents-section.tsx` |
| Zvoove step | `lib/zvoove/outbound/receipt-export*.ts`, `receipt-reconciliation-service.ts` |
| Durable recovery | `app/api/internal/submission-receipts/run/route.ts`, `deploy/systemd/powerpeople-submission-receipts.{service,timer}` |

## The PDF

German, multi-page A4, Noto Sans embedded (OFL 1.1, see `lib/receipt/fonts/README.md`). Sections: Vorgang
(applicant, e-mail, submission time in Berlin time *and* UTC, Nachweis-ID, form version, evidence level),
every questionnaire section of the submitted catalog version (full values, nothing masked: IBAN, bank name,
BIC, Steuer-ID, Sozialversicherungsnummer), Hochgeladene Dokumente (as of submission), Erklärungen und
Bestätigungen (wording as shown, confirmation time), Technische Nachweise, Integrität (SHA-256 of the
snapshot and of the catalog, generator version). Page numbers "Seite x von y" on every page.

What is distinguished, never blended:

* **Explicit applicant confirmations** - the three declarations, each with the recorded time; a declaration
  that was not presented ("kein Dokument hochgeladen") says so instead of showing a confirmation.
* **Recorded technical events** - access method with basis `aufgezeichnet (Verweis auf einen versendeten Link)`.
* **Inferred information** - every access fact whose basis is `inferred_*` is labelled **"abgeleitet"**. The
  PDF states that identity is not verified ("Keine Identitätsprüfung") and that inferred facts prove no identity.
* **Automatically determined values** - the bank facts derived from the IBAN carry "Automatisch ermittelt,
  nicht vom Bewerber eingegeben".
* **Legacy evidence** - a `legacy_unconfirmed` snapshot yields a receipt with a prominent notice
  ("Altbestand - nicht bestätigt") and the evidence level in the Vorgang block; it is never presented as a
  confirmed submission.
* **Absent / inapplicable values** - "Keine Angabe" / "Nicht beantwortet" / "Nicht anwendbar (Frage wurde nicht gestellt)";
  nothing is invented. A character the font cannot draw is shown as `?` with a note on the last page (the
  exact value remains in the snapshot).

The output is deterministic (same snapshot + same `RECEIPT_GENERATOR_VERSION` = byte-identical PDF): fonts
are embedded under fixed names, document dates are the submission time, there are no random ids. Any change to
layout, wording or fonts **must bump `RECEIPT_GENERATOR_VERSION`**. A finalized receipt is never regenerated, so
old receipts keep their generator version.

## Storage and lifecycle

* Private bucket `submission-receipts` (PDF only, 5 MB). A dedicated bucket rather than `applicant-documents`:
  different classification (system evidence, never applicant-uploaded, no signed upload URLs), separate
  lifecycle and retention. No storage policy; only the service role touches it; browsers never get a path or URL.
* `submission_receipts`: one row per snapshot (`unique(submission_id)`), `pending -> generating -> finalized | failed`.
  Finalized rows hold path, SHA-256, size, generator version and time and are **immutable** (trigger, also against
  a superuser; deletable only through the applicant cascade). The table has no write grant for any role; the
  stored path and checksum are readable only through the authorizing RPCs.
* The receipt is **not** an `applicant_documents` row: it never counts as an uploaded or required document and does
  not touch reminders, completion, the missing-documents summary or the Lohn "new documents" count.
* Generation: claim (database lease, 5 min) -> read snapshot via `get_applicant_submission_for_receipt` -> verify
  its SHA-256 and shape -> render -> hash -> upload (a new path per attempt, `upsert:false`, never overwrites) ->
  read back and compare -> finalize under the claim token. Any failure records a closed failure code (no free text)
  and removes the object. Two concurrent generators cannot both finalize; a generator that lost its lease cannot
  finalize (and removes its object).
* Automatic attempts are bounded (5) with exponential backoff (2, 4, 8, 16 min); a manual attempt (Office) ignores
  both but never steals a live lease.

## Automatic generation and recovery

1. `submitReviewAction` succeeds -> `after()` calls `generateSubmissionReceipt(applicantId)`. The applicant's
   result is already decided and carries nothing about the PDF; the call never throws.
2. The durable recovery is the systemd timer `powerpeople-submission-receipts.timer` (every 5 min) calling the
   loopback route `/api/internal/submission-receipts/run` (bearer secret `SUBMISSION_RECEIPT_CRON_SECRET`). It generates
   every receipt that is missing, failed (within the bound, past backoff) or interrupted. It is independent of the retired
   Zvoove scheduler and of the active discovery timer.
3. Office can retry a single receipt from the applicant page (pending / failed / interrupted).

If the timer is not installed the receipt is still generated after the response and by the Office retry; the timer is the
safety net for a restart in between or repeated failure.

## Office and Lohn

* Office: first row of the existing "Dokumente" table: status (Wird erstellt / Verfügbar / Erstellung fehlgeschlagen /
  Erstellung unterbrochen), creation time, Öffnen, Herunterladen, retry. Branch authorization is the existing
  `office_get_*` pattern (`p_office_branch`).
* Lohn: first entry of the existing Lohn "Dokumente" section, read-only (Öffnen, Herunterladen only; no decision, not part
  of the review progress). Authorization is the **same predicate as the Lohn applicant page**
  (`lohn_get_submission_receipt` requires a Lohn user whose branch has the applicant as a work item: workflow status
  `exported`). Not exported = not found. No separate Lohn lifecycle and no copy: Office and Lohn read the very same
  stored object (tests compare the SHA-256).
* Download: authenticated route handlers that fetch the object server-side, verify **size and SHA-256 against the recorded
  values**, and only then answer (`application/pdf`, `Cache-Control: private, no-store`, `nosniff`, `CSP: sandbox`).
  No storage URL or path ever reaches the browser. The file name is controlled (`Einreichungsnachweis_YYYY-MM-DD.pdf`,
  Berlin submission date, no applicant data).

## Zvoove

The receipt follows the applicant's documents inside the existing document-export phase (full export and documents-only export):
same claim, same per-document idempotency key (receipt, content checksum, target, route), same presence guard before a retry,
same time budget, same uncertain-outcome handling (`reconciliation_required`, never retried blindly), same audit table
(`applicant_zvoove_document_exports` now references **either** a document **or** a receipt - CHECK-enforced - and a receipt row can
only name route `PE` and only its own stored checksum). Existing AE / IS / GB mappings are untouched.

### The PE mapping is NOT verified - real PE export is OFF

`lib/zvoove/outbound/receipt-export-gate.ts`: two independent switches must both be on: the verification constants
(`PE_CANDIDATE_MAPPING_VERIFIED`, `PE_EMPLOYEE_HANDLING_VERIFIED`, both `false`, changed only by a reviewed commit that records the
evidence) **and** `ZVOOVE_RECEIPT_EXPORT_ENABLED=true`. Until then the step is inert and no receipt is sent. No production Zvoove call was
made; everything is tested against mocks.

Verification still required (needs the live tenant):

1. **Candidate**: the tenant has Kontakt type `PE` (a historical candidate with a PE Kontakt, or the tenant's Kontakt-type configuration).
2. **Candidate**: creating a Kontakt with `contactTypeId = subject = "PE"` and `contactOperatorId` from `ZVOOVE_CONTACT_OPERATOR_ID` is accepted
   (no HTTP 400), and a PDF upload to it reads back byte-identical.
3. **Employee-resolved applicants**: the employee file endpoint carries **no** document type or topic, so "PE / PE" cannot be expressed there.
   How such a receipt must be filed (a document group, another endpoint, or not at all) is a business/tenant decision. Employee export stays
   refused until decided, regardless of the environment switch.

Then flip the constants in a reviewed PR, set `ZVOOVE_RECEIPT_EXPORT_ENABLED=true`, and watch the first export of one test candidate.

## Rollout boundary (historical submissions)

Migration `20261030090000_receipt_rollout_erasure_history.sql` records ONE immutable boundary row, `submission_receipt_rollout.active_since = now()`
at the moment the migration is applied (no literal). The recovery sweep, the post-submission attempt and every claim only act on submissions
created at or after it (`internal_receipt_generation_allowed`). A snapshot-holder from before it - confirmed or `legacy_unconfirmed` - is never
processed automatically, no row is created, Office shows no receipt row and the retry refuses. Generating one requires a separate, recorded
decision: `authorize_historical_receipt_generation(applicant, office user of that branch, reason)` (service role; `authorizeHistoricalReceiptAction`,
not wired to any button yet), stored with who/why/when and immutable. After it the receipt shows as pending and is created by the normal paths
(legacy evidence stays labelled legacy). Without a boundary row nothing is eligible.

## Erasure

The application has no applicant-deletion workflow (and none was invented). The safe integration point for a reviewed erasure procedure is
`eraseApplicantWithStorage` (`lib/receipt/receipt-erasure.ts`, service role, wired to nothing): it refuses while Zvoove export evidence references the
applicant's documents/receipt (retention decision), removes the private receipt and document objects first, aborts without touching the database if
a removal fails, and then calls `delete_applicant_after_storage_cleanup`, which itself refuses while any such object remains. Receipt immutability is
unchanged: the row still disappears only through the guarded cascade. A crash between object removal and database deletion leaves a finalized
receipt whose object is gone (downloads report "nicht abrufbar"), never an orphaned object.

## Legacy submissions

Applicants who submitted before the evidence model have no snapshot. For them **no receipt is created or backfilled**, none is
reconstructed from the (mutable) profile, Office shows no receipt row, and the retry action refuses. `legacy_unconfirmed` snapshots
(five-argument RPC callers) do get a receipt, labelled as legacy evidence.

## Privacy, retention, erasure

* Private storage only; Office/Lohn authorization as above; no applicant access; no applicant e-mail attachment; no logging of values
  (logs carry closed codes only; the failure code vocabulary is fixed in a CHECK); no IP / user-agent collection (unchanged).
* **Erasure**: a receipt disappears only with the whole applicant (guarded cascade, like the snapshot). The **storage object is not removed
  by the cascade**; an erasure procedure must delete `submission-receipts/<applicant_id>/…` too. While a Zvoove export row references the
  receipt (`ON DELETE RESTRICT`, like documents) the applicant cannot be deleted without a deliberate, reviewed procedure.
* **Retention period: not decided.** The receipt contains full IBAN / Steuer-ID / SV-Nr. A business/legal decision is needed on how long
  it is kept (and whether Zvoove's copy is covered by the same period). Nothing here deletes anything on a schedule.
* Failed attempts remove their own object; an object orphaned by a crash between upload and finalize is private, unreferenced, bounded by
  the attempt limit, and can be found by listing paths that no `submission_receipts.storage_path` references.

## Deployment dependencies

1. Apply `20261029090000_submission_receipts.sql` and `20261030090000_receipt_rollout_erasure_history.sql` (additive; apply together, the second sets the boundary). It requires the EIN-01B/C migrations.
2. Deploy and restart the application (`npm ci` installs `@pdf-lib/fontkit`; the fonts ship in the repo).
3. Install the recovery timer and its secret (`deploy/systemd/README-submission-receipts.md`).
4. Existing submissions are NOT backfilled: the boundary is set when the migration is applied, so only later submissions are automatic.
   Historical receipts need the separate authorization above.
