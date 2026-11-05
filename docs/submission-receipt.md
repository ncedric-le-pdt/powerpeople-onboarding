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

### PE status: candidate PE operations are unverified, so receipt export is OFF

The receipt is part of the normal document-export phase (full export and documents-only export): no separate export, no extra button. It is held back
by `lib/zvoove/outbound/receipt-export-gate.ts`, which keeps the facts apart:

| Fact | State |
| --- | --- |
| The tenant has Kontakte of type `PE` | Observed (production GET evidence reported by the owner); proves the type code exists, gates nothing |
| Uploading the receipt into an **existing** PE Kontakt | **Not verified**: `PE_KONTAKT_UPLOAD_VERIFIED = false`. The adapter is type-agnostic and its tests mock Zvoove, so they show our request shape, not how this tenant treats a PE Kontakt. The endpoint is in production for AE / IS / GB, which makes success likely but is not PE evidence |
| Creating a **new** PE Kontakt (`contactTypeId = subject = "PE"`, operator from `ZVOOVE_CONTACT_OPERATOR_ID`) | **Not verified**: `PE_KONTAKT_CREATE_VERIFIED = false` |
| Employee destination | **Approved by the owner as an ordinary PDF employee file, no PE classification**: `EMPLOYEE_ORDINARY_FILE_APPROVED = true`. The employee upload and list endpoints have not been exercised live yet |

Once upload evidence exists and `ZVOOVE_RECEIPT_EXPORT_ENABLED=true` (operations switch, off by default), a candidate-linked export also sends the finalized
receipt, **only into a PE Kontakt that already exists**; it never creates one until the create contract is verified. A candidate without a PE Kontakt
is not an export problem: nothing is written, no audit row is added, the ordinary documents' result is untouched, and Office shows the receipt as
pending ("sobald der Bewerber in zvoove einen PE-Kontakt hat"). Everything else is as for documents: exact-key idempotency (a settled receipt is never sent
again), a Zvoove read before any retry of a possibly-landed upload, uncertain outcomes recorded as `reconciliation_required` and never retried blindly, one
audit row per real attempt, and the same read-back check. A genuine receipt failure (upload failed, uncertain, not generated yet) is reported as an issue
and makes the run `partial_success`, never `failed`; documents that transferred keep their own exported state.

**Employee-linked applicants** use the endpoint every employee document uses (`POST /v1/employees/{id}/files`), which carries no document type or topic.
The owner has approved filing the receipt there as an ordinary PDF employee file, distinguishable only by its controlled file name. No PE classification is
claimed or sent; the route `PE` in the audit row is only our internal idempotency label (the database requires it for receipt rows). The step runs through the
same code as documents: the employee adapter, exact-key idempotency, a read of the employee's document list before any retry of a possibly-landed upload,
`reconciliation_required` for uncertain outcomes, and read-back of the uploaded bytes. The employee adapter has not been exercised live, so
`ZVOOVE_RECEIPT_EXPORT_ENABLED` must stay off until one controlled employee transfer has been checked (see step 3 below).

**The environment switch is shared, so the first transfer runs in test mode.** Setting `ZVOOVE_RECEIPT_EXPORT_ENABLED=true` on its own opens employee-linked
receipts for every employee. Do not do that for the first transfer. Use the test-mode guard (`lib/zvoove/outbound/receipt-export-gate.ts`):

| Variable | Meaning |
| --- | --- |
| `ZVOOVE_RECEIPT_EXPORT_ENABLED` | Global switch. Off by default. Nothing is sent without exactly `true` |
| `ZVOOVE_RECEIPT_EXPORT_TEST_MODE` | Restricts receipts to the allowlist. Unset, empty or exactly `false` is off; **any other value is on** (a typo such as `TRUE` restricts, never widens) |
| `ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS` | Comma-separated zvoove **employee resource ids**, digits only, e.g. `400000009,400000010`. A non-empty value also turns the restriction on by itself |

While restricted a receipt is written only if the global switch is on, the target is an employee, the list parses, and it contains the exact resource id that
identity verification resolved for this export claim. A missing, empty or malformed list (an empty entry, a trailing comma, letters, a leading zero) blocks every
receipt. Candidates are always blocked in test mode. Candidate ids and Personalnummer values are never compared. The guard is checked at the start of the receipt
step and again immediately before the write (the retry path after a possibly-landed upload ends there too). It only adds a restriction: it runs after the export
claim and identity verification, never replaces idempotency, and ordinary document exports are unaffected by it (a blocked receipt returns nothing, so the run
is not marked incomplete). Office shows such a receipt as "Testbetrieb: ... nur für freigegebene Test-Mitarbeiter".

#### Establishing a valid employee-linked test record (no production writes by us)

At the time of writing production had 81 candidate links and no employee link, so a test record has to be created through the normal flow, not by editing
`zvoove_links`:

- A link is created by the regular zvoove invitation import. At export time the stored resource id is verified against the stored Personalnummer. When zvoove
  now holds that id as an **employee** (the candidate was hired), the existing identity fallback (same numeric id, other resource type, only trusted when its own
  `externalPayrollEmployeeNumber` confirms the Personalnummer) re-links the applicant to `employee`.
- So the safe route is a **staff test person**: invite them through the normal flow as an applicant, have them submit (a finalized receipt exists), and let your
  zvoove administrator hire/convert that person to an employee in zvoove with the matching payroll number. Then run the ordinary document export once; the link
  becomes `employee` through the existing reconcile step. Confirm with a read-only query (`select resource_type, zvoove_resource_id from zvoove_links where
  applicant_id = '<the test applicant>'`) that the type is `employee`, and take that resource id for the allowlist.
- Never use a real applicant, and never insert or update `zvoove_links` by hand. If no staff person can be converted, the transfer cannot be verified in this
  tenant; the mocked tests then remain the only evidence and the switch stays off.

Rollback is instant and needs no deploy: unset `ZVOOVE_RECEIPT_EXPORT_ENABLED` (or set it to anything but `true`) and restart. Leaving `TEST_MODE` on
keeps the restriction if the switch is ever turned on again.

Verification still required (needs the live tenant):

1. **Candidate upload**: one controlled export of a harmless PDF into the existing PE Kontakt of a named test candidate reads back byte-identical
   (step 2-4 below). Then set `PE_KONTAKT_UPLOAD_VERIFIED = true`.
2. **Candidate create**: creating a Kontakt with `contactTypeId = subject = "PE"` on a test candidate without one is accepted (no HTTP 400) and the upload
   reads back identical. Then set `PE_KONTAKT_CREATE_VERIFIED = true`.
3. **Employee** (approval given; live check outstanding), in test mode only:
   1. Prepare the staff test applicant as described above and note the zvoove employee id (read-only).
   2. Before: `node scripts/zvoove/pe-evidence-probe.mjs employee <id>` and record the document count.
   3. Set `ZVOOVE_RECEIPT_EXPORT_TEST_MODE=true`, `ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS=<id>`, `ZVOOVE_RECEIPT_EXPORT_ENABLED=true`; restart.
   4. In Office click "Neue Dokumente an zvoove übertragen" once for that applicant. Expect one `success` row with `submission_receipt_id` set, exactly one new
      PDF on that employee in zvoove, and the receipt row reading "Exportiert".
   5. Click again: nothing new. Run the probe again: the count is up by exactly one.
   6. Roll back: unset `ZVOOVE_RECEIPT_EXPORT_ENABLED`, restart. Widening beyond the test employee is a separate decision.

### What Office sees while PE export is not (yet) possible

The receipt row of the Dokumente table always carries a transfer line (`lib/office/receipt-transfer-state.ts`), so the receipt is never
silently left out:

| State | Shown as |
| --- | --- |
| transferred | Exportiert |
| not activated (not verified, or environment switch off) | Übertragung blockiert - PE noch nicht aktiviert |
| employee-linked without the approval constant (not the case today) | Übertragung blockiert - PE-Ziel für Mitarbeiter nicht eingerichtet |
| test mode on, employee-linked | Übertragung ausstehend - Testbetrieb, nur für freigegebene Test-Mitarbeiter |
| not linked to a zvoove record | Übertragung blockiert - keinem zvoove-Datensatz zugeordnet |
| candidate has no PE Kontakt yet, creating one not yet allowed | Übertragung ausstehend - sobald der Bewerber in zvoove einen PE-Kontakt hat |
| open, applicant not exported yet | Übertragung ausstehend - wird mit der Übertragung des Bewerbers gesendet |
| open, applicant exported | Übertragung ausstehend - "Neue Dokumente an zvoove übertragen" sendet den Nachweis |
| clean failure | Übertragung fehlgeschlagen (retryable) |
| uncertain | Übertragung unklar - Abgleich erforderlich (never retried automatically) |

With the gate open, an export that finds a receipt that exists but is not generated yet reports it (`receipt_not_ready`) instead of
reporting a clean success. A legacy applicant without any receipt has none to export. A closed gate returns nothing from the export step
by design (the blocked state above is the visible signal), so activation work that has not happened cannot turn every export into an issue.

### PE evidence probe (read-only)

`scripts/zvoove/pe-evidence-probe.mjs` makes exactly one GET request (production `https://api.zvoove.cloud`, `Authorization: Bearer`, the same as the
integration), cannot write, follows no redirects and times out after 10 s. It prints a fixed set of lines only: HTTP status, item count, Kontakt type
codes with counts, or field names. It never prints a response body, an id, a name, a subject, a file name or the key. It is not run by CI and
`tests/unit/scripts/pe-evidence-probe.test.ts` covers it with mocked responses.

**Run it without the key entering shell history or the process list** (the key is typed at a hidden prompt, lives only in this shell session's
environment for one command, and is never written to a file):

```bash
read -rs ZVOOVE_API_KEY && export ZVOOVE_API_KEY
node scripts/zvoove/pe-evidence-probe.mjs candidate <candidateId>
node scripts/zvoove/pe-evidence-probe.mjs employee <employeeId>
unset ZVOOVE_API_KEY
```

Do not paste the key into the command line, do not put it in `.env` files for this, and close the terminal afterwards.

**Getting the ids without exposing personal data.** The probe needs only a numeric zvoove id, never a name. Candidate: any historical candidate that
already has Kontakte (for example one of the candidates already exported by PowerPeople). Ask the zvoove administrator for one id, or read it from
the applicant's own Office page (it shows the linked zvoove record) or from the PowerPeople database
(`select zvoove_resource_id from zvoove_links where resource_type = 'candidate' limit 1;`, no join to any name column). Employee: the same
with `resource_type = 'employee'`. Prefer a staff or test record; the output contains no personal data either way.

**What each result proves, and what it does not.**

| Output | Proves | Does not prove |
| --- | --- | --- |
| `http_status: 200` and `result: ok` | The key works and the endpoint answers in the expected shape | That any write would be allowed |
| `401` / `403` (`authentication_failed`) | The key is wrong, revoked or lacks the permission | Anything about PE |
| `has_PE_kontakt: true` (candidate) | The tenant already has a Kontakt of type `PE` on a real candidate, so the type code exists | That creating a PE Kontakt with our operator is accepted, or that a PDF upload reads back identical (needs the one controlled write on a test candidate) |
| `has_PE_kontakt: false` | Nothing: that one candidate simply has none. Try another candidate | That the type does not exist |
| `document_field_names` (employee) | Which fields the employee document listing carries. If no type, group or topic field appears, "PE / PE" cannot be expressed for employee files through this endpoint | That upload accepts such a field (the listing is not the upload contract), or what the business wants for employee receipts |

Still unverified after a clean probe, and only answerable by the live tenant: that a Kontakt create with `contactTypeId = subject = "PE"` and
`ZVOOVE_CONTACT_OPERATOR_ID` is accepted, the PDF round trip, and the business decision for employee-linked applicants.

### Activation procedure (candidate-linked applicants)

Evidence helper (read-only, GET only, prints counts and field names, never personal data): `scripts/zvoove/pe-evidence-probe.mjs candidate <id>` tallies the
Kontakt types of a candidate the owner names (a `PE` entry proves the tenant defines the type); `... employee <id>` lists the field names of the employee
document listing (shows whether a document type or group exists for employee files). It needs `ZVOOVE_API_KEY` and is not run by CI.

Everything in code is in place; only the tenant evidence and the two switches are left. Do these in order, stopping at the first failure:

1. Read-only: in zvoove, confirm the Kontakt type `PE` exists (Kontakt-type configuration, or a historical candidate that already has a PE Kontakt).
2. Name one **test candidate** (never a real applicant) and have the project owner approve one controlled write on it.
3. On the test candidate only: create a Kontakt with type and subject `PE` using the operator in `ZVOOVE_CONTACT_OPERATOR_ID`, upload a harmless
   PDF to it, and confirm it reads back byte-identical (the adapter does exactly this and refuses anything else).
4. Record the evidence (type exists, create accepted, read-back identical, where the Kontakt appears in the zvoove UI) in the PR description.
5. Reviewed PR: set `PE_KONTAKT_UPLOAD_VERIFIED = true` if the test candidate already had a PE Kontakt (it is then reused), and `PE_KONTAKT_CREATE_VERIFIED = true` only if the
   Kontakt was created by this test.
6. Deploy, then set `ZVOOVE_RECEIPT_EXPORT_ENABLED=true` and `ZVOOVE_CONTACT_OPERATOR_ID` in the environment and restart the service
   (`ZVOOVE_RECEIPT_EXPORT_ENABLED` can be set back to anything else to stop it again without a deploy).
7. First production export: one already-exported candidate-linked applicant with a finalized receipt. Click "Neue Dokumente an zvoove übertragen".
   Expect exactly one `success` row with `submission_receipt_id` set, one PE Kontakt in zvoove, and the receipt row reading "Exportiert".
   A second click must do nothing.
8. Backfill the remaining finalized receipts of exported candidate-linked applicants through the same button, a few at a time, stopping at
   the first `failed` or `reconciliation_required`.

Employee-linked applicants need no PE evidence; they are filed as ordinary employee files and are checked by the controlled employee transfer in step 3 of the verification list.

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

### C. Enable Zvoove PE export (not part of this rollout)
Stays disabled: the verification constants in `receipt-export-gate.ts` are `false` and `ZVOOVE_RECEIPT_EXPORT_ENABLED` is unset. It needs the tenant verification above, a
reviewed code change and a separate deployment.

### Recovery and rollback limits
* The migrations are forward-only. Rolling back the application is safe (the old build ignores the new tables; the receipts bucket and rows stay). Rolling back the
  database is not supported: finalized receipts are immutable evidence and referenced by export history.
* The boundary cannot be moved or removed once set (by design). A mistaken early activation cannot be undone; its only effect is that later submissions get receipts.
* To stop generation: stop the timer (`systemctl disable --now powerpeople-submission-receipts.timer`); the post-submission attempt and the Office retry remain, failures never
  affect submissions. Receipts already generated stay.
* A restored database backup older than receipts leaves storage objects without rows: private, unreferenced, removable by listing paths not in `submission_receipts.storage_path`.
