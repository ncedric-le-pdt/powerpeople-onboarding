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

### The receipt as a PE Kontakt (candidate, also after conversion)

The receipt is part of the normal document-export phase (full export and documents-only export): no separate export, no extra button, no manual step. When
Office exports an applicant, the step after the documents does this:

1. Resolve the applicant's zvoove identity exactly as the export already does (stored resource id verified against the stored Personalnummer).
2. Read the stored receipt: the PDF generated and stored at submission, fetched from private storage and sent only if its size and SHA-256 equal the values
   recorded then. Nothing is regenerated at export time.
3. Read the candidate's files first: a byte-identical copy of the receipt that is already there, in whichever PE Kontakt, is adopted and nothing is uploaded.
4. Otherwise look up the candidate's PE Kontakt with the candidate adapter AE / IS / GB already use. Only the contact **type** decides whether one exists: a PE
   Kontakt with any Thema, including the descriptive ones the tenant holds from manual entry, is reused, and a differing Thema never causes a second Kontakt.
   With several PE Kontakte the choice is deterministic: PowerPeople's own (Thema exactly `PE`) first, then the lowest Kontakt id; list order never matters
   (`pickKontakt`). Only when there is no PE Kontakt at all is exactly one created (`contactTypeId = subject = "PE"`, `completed`, operator from `ZVOOVE_CONTACT_OPERATOR_ID`).
5. Upload the PDF into that Kontakt (`POST /v2/candidates/{id}/contacts/files`, the established multipart mechanism) and read the file back; the byte-identical
   check is the adapter's existing one.
6. Record the result in the audit table (`applicant_zvoove_document_exports` references either a document or a receipt) and show it in Office.

**Idempotency.** The key is (receipt, content checksum, target, route `PE`): a settled receipt is never sent again, so a second export neither creates a
second Kontakt nor uploads the PDF again. A retry after a possibly-landed upload reads the Kontakt's files first and adopts a byte-identical copy; an
unreadable listing sends nothing (for a plain first export the file read is best effort, so a candidate with a very long or unreadable file list still gets its receipt). An uncertain create or upload is recorded `reconciliation_required`, never retried blindly, and is recovered through the same
Office reconciliation as documents (`receipt-reconciliation-service.ts`, which reads the candidate Kontakt's files). One audit row per real attempt.

**Converted applicants.** If the candidate has since become an employee, the receipt still goes to the PE Kontakt of the original candidate (the same
numeric zvoove id, which the existing identity fallback already relies on); the ordinary employee file endpoint is never used for it. The audit row keeps the
identity-resolved target (employee) and carries no Kontakt id, because the table refuses one on an employee row. Because a copy may have been sent while the
applicant was still a candidate, the file read before the upload is strict for a converted applicant: an identical copy is adopted, and an unreadable listing sends nothing.
If zvoove no longer serves the candidate's Kontakte after a conversion, the lookup fails cleanly and is reported as a receipt issue (see Residual risks).

**Ordinary documents are independent.** Receipt problems (not generated yet, upload failed, uncertain, claim time budget) are issues of the run, which becomes
`partial_success` ("incomplete"), never `failed`; documents that transferred keep their own exported state. A legacy applicant without any receipt has none to export.

**Activation.** One operations switch, off by default: `ZVOOVE_RECEIPT_EXPORT_ENABLED=true`. With it unset the step returns before any database read or zvoove
call, so deploying sends nothing. Set it, restart the service to switch on; set it to anything else and restart to switch off, without a deploy. Receipts of
applicants exported earlier follow on their next Office export (the transfer line on their page says so).

**Evidence in the repository** (what the code stands on, and what it does not):
* AE / IS / GB Kontakt creation and PDF upload with exactly this mechanism are in production code and history (v2 create, operator, Thema = type code).
* A read-only GET of the production tenant (2026-10-14) showed that the PE Kontakt type exists and that an existing, manually created PE Kontakt holds a PDF.
* The repository contains no recorded API write of a PE Kontakt or a PE upload; that this tenant accepts them is the owner's statement, not something recorded
  in code or tests. The mocked tests cover our request shape, idempotency, reconciliation and Office states.

**Residual risks.** (1) For a converted applicant the candidate's Kontakt endpoints must still answer; if not, the receipt is reported as an issue and the
documents are unaffected. (2) A receipt sent as a candidate whose recording was uncertain, followed by a conversion, is looked up under the new identity, so it
relies on the Kontakt-file read (not on the earlier uncertain row) to avoid a duplicate. (3) With several PE Kontakte and no identical copy yet, the receipt goes to the deterministic choice above, which may not be the one a person would pick.

### What Office sees

The receipt row of the Dokumente table always carries a transfer line (`lib/office/receipt-transfer-state.ts`), so the receipt is never silently left out:

| State | Shown as |
| --- | --- |
| transferred | Exportiert |
| switch off | Übertragung blockiert - PE noch nicht aktiviert |
| not linked to a zvoove record | Übertragung blockiert - keinem zvoove-Datensatz zugeordnet |
| on, applicant not exported yet | Übertragung ausstehend - wird mit der Übertragung des Bewerbers gesendet |
| on, applicant exported | Übertragung ausstehend - "Neue Dokumente an zvoove übertragen" sendet den Nachweis |
| clean failure | Übertragung fehlgeschlagen (retryable) |
| uncertain | Übertragung unklar - Abgleich erforderlich (never retried automatically) |

With the switch on, an export that finds a receipt that exists but is not generated yet reports it (`receipt_not_ready`) instead of reporting a clean success.

## Rollout boundary (historical submissions)

Applying the migrations does **not** activate automatic generation. `submission_receipt_rollout` starts empty and, without a boundary row, nothing is
eligible (fail closed). Activation is the explicit, service-role-only operation `select * from public.activate_receipt_rollout();` during the production
cutover: it records the actual activation time in one immutable row, is idempotent (a second call returns the existing boundary with
`activated_now = false`) and the boundary can never be moved or removed (trigger). `select public.receipt_rollout_status();` returns the boundary or `null`.

One definition (`internal_receipt_generation_allowed`) is used by the recovery sweep, the post-submission attempt (claim), every claim and the Office
retry: a submission is eligible only if it was created at or after the boundary. Everything earlier - confirmed or `legacy_unconfirmed`, including
submissions made between the application deploy and the activation - is historical: never processed automatically, no row, no object, Office shows no
receipt row and the retry refuses. Generating one requires the separate, recorded decision
`authorize_historical_receipt_generation(applicant, office user of that branch, reason)` (`authorizeHistoricalReceiptAction`, not wired to a button yet;
immutable, with who/why/when). After it the receipt shows as pending and the normal paths create it (legacy evidence stays labelled legacy).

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

## Snapshot reader: bound to a generation claim

`get_applicant_submission_for_receipt(uuid)` (SECURITY DEFINER, owner `postgres`, `search_path = ''`, EXECUTE for
`service_role` only) returns the complete snapshot of whatever applicant id it is given and does no authorization
of its own. `get_submission_evidence_for_claim(receipt_id, claim_token)` (migration `20261110090000`) is the
replacement the application uses: it returns the snapshot of the submission a receipt belongs to **only** while that
receipt is `generating`, the token is its current claim token and the lease has not expired. The token comes from
`claim_submission_receipt_generation`, which already enforces the rollout boundary, historical authorization, the
attempt bound/backoff and the single-writer lease, and never issues one for a finalized receipt. A wrong applicant id,
another applicant's token, a stale token or a finalized receipt read nothing, and a leaked service-role key can no
longer read an arbitrary or already finalized snapshot.

Rollout: migrate, deploy the application, verify a receipt is generated; **then** a separate follow-up migration
revokes `service_role`'s EXECUTE on the old reader (the previous build still calls it, so the revoke must not ship
with this change). Not applied to production by this change.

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

## Deployment: exact order

Three separate stages. Only A is needed to merge and deploy; B and C are deliberate later decisions.

### A. Prepare the feature (nothing is generated yet)
1. **Preflight**: production database backup/restore point confirmed; `origin/main` contains EIN-01B/C and BANK-02 migrations through
   `20261028090000`; `select to_regclass('public.submission_receipts');` is null; `ZVOOVE_RECEIPT_EXPORT_ENABLED` is unset in `.env.local`.
2. **Database migrations** (in order, forward-only): `20261029090000_submission_receipts.sql`, `20261030090000_receipt_rollout_erasure_history.sql`.
   Verify: `select public.receipt_rollout_status();` is `null`; `select count(*) from public.submission_receipts;` is 0.
3. **Application deployment**: `git pull`, `npm ci` (installs `@pdf-lib/fontkit`; fonts ship in the repo), `npm run build`, restart the app. Until activation the
   post-submission hook finds nothing eligible and creates nothing.
4. **Secret**: add `SUBMISSION_RECEIPT_CRON_SECRET` to `.env.local`, restart the app.
5. **Recovery timer**: install `powerpeople-submission-receipts.{service,timer}` (`deploy/systemd/README-submission-receipts.md`). Existing timers are not modified;
   `deploy/systemd/verify-zvoove-timers.sh` must still report discovery as the only Zvoove scheduler.
6. **Health checks**: the route without secret answers 401 (`curl -X POST http://127.0.0.1:3000/api/internal/submission-receipts/run`); a manual
   `systemctl start powerpeople-submission-receipts.service` succeeds and returns `{"due":0,...}`; Office and Lohn applicant pages still render.

### B. Activate automatic generation (explicit cutover)
7. Do this right after steps 3-6, because submissions made between the deploy and the activation count as historical (they would need the authorization below).
   Run `select * from public.activate_receipt_rollout();` once (service role / database owner). Record the returned `active_since`.
8. **Post-activation verification**: `receipt_rollout_status()` equals the recorded time; a new test submission gets a finalized receipt within seconds
   (`select status from submission_receipts order by created_at desc limit 1`), visible in Office (and Lohn once exported); **historical applicants are not processed**:
   `select count(*) from submission_receipts r join applicant_submissions s on s.id = r.submission_id where s.created_at < (select active_since from submission_receipt_rollout);`
   must stay `0`, and a sweep (`systemctl start ...service`) returns `due` only for post-activation submissions.

### C. Enable Zvoove PE export (separate from this rollout)
Stays disabled until `ZVOOVE_RECEIPT_EXPORT_ENABLED=true` is set in the environment and the service restarted (see "The receipt as a PE Kontakt"). Deploying the
code does not switch it on.

### Recovery and rollback limits
* The migrations are forward-only. Rolling back the application is safe (the old build ignores the new tables; the receipts bucket and rows stay). Rolling back the
  database is not supported: finalized receipts are immutable evidence and referenced by export history.
* The boundary cannot be moved or removed once set (by design). A mistaken early activation cannot be undone; its only effect is that later submissions get receipts.
* To stop generation: stop the timer (`systemctl disable --now powerpeople-submission-receipts.timer`); the post-submission attempt and the Office retry remain, failures never
  affect submissions. Receipts already generated stay.
* A restored database backup older than receipts leaves storage objects without rows: private, unreferenced, removable by listing paths not in `submission_receipts.storage_path`.
