# Belehrungsnachweis -> zvoove Personalakte upload (BEL-P9)

Scope: after a Belehrung cycle is completed, the finalized, immutable completion PDF (`Belehrungsnachweis`) is uploaded
to the employee's file store in zvoove. This is **independent of the OSH date export (BEL-P5)**: its own ledger,
state, retries, audit trail, job, gate and status line. A failure of one never blocks the other, and the PDF stays
openable in Office in every state.

Everything here is **off by default**. Merging or deploying changes nothing. No live upload has ever been run.

## What is sent

`POST /temp-staffing-de/v1/employees/{id}/files` (the existing employee upload adapter), `multipart/form-data`:

| Field | Value |
|---|---|
| `File` | the stored PDF bytes, read from private storage and verified against the recorded size and SHA-256 immediately before the send |
| file name | `Belehrungsnachweis_<Berlin submission date>_<first 8 hex of the SHA-256>.pdf` (`completionExportFilename`; no personal data) |
| `DocumentCategoryId` | the destination approved in the audited policy (below). **Never defaulted, hardcoded or guessed** |
| `Description` | `Belehrungsnachweis (Sicherheitsbelehrung, Folgebelehrung Infektionsschutz) vom TT.MM.JJJJ` |
| `CreatedAt` | the Berlin completion day, `YYYY-MM-DDT00:00:00` (OpenAPI: "if not provided, system time is used"; local-time semantics are not documented) |
| `ValidFrom` / `ValidTo` | **not sent**: their meaning for this document type is unconfirmed |

Result: `201 {contactId, contactDbId}`, the file identity used for the read-back and recorded in the ledger.
zvoove has no DELETE and no idempotency key for files, so a wrong upload cannot be taken back. That is why the gates
below exist. One upload per finalized completion document = per Belehrung cycle (the PDF holds both trainings; a
renewal is a new cycle with a new PDF).

## Gates (all must hold, in this order)

1. `BELEHRUNGEN_PE_EXPORT_ENABLED=true` in the application environment. Anything else: the job reads nothing and sends
   nothing.
2. A **go-live cutoff** in the audited policy. Without one nothing is enqueued. Only documents that were finalized
   **and** submitted at or after the cutoff are ever enqueued: there is **no automatic backfill** of historical PDFs.
   The cutoff can only move forward and cannot be set more than one hour in the past. A backfill needs its own
   approved policy and ticket.
3. An **approved destination** (zvoove document category, `DocumentCategoryId`) in the audited policy. Without one the
   job refuses to upload, even with the switch on.
4. The person is a zvoove **employee** (a candidate waits, shown as "Wartet auf Mitarbeiter-Anlage").
5. **Verified identity.** The PDF records the Personalnummer it printed and its source. Before sending, the live zvoove
   employee is read and the database check `check_belehrung_completion_identity` must answer `match`. Anything else
   blocks the row with a closed reason:
   - `identity_not_matching`, `identity_not_recorded`, `identity_unavailable`, `employee_unresolved`
   - `identity_transition_evidence_required`: the PDF printed a candidate id and the employee now has a payroll
     number. There is no recorded transition evidence yet, so this **stays blocked** (Office sees "Personalnummer hat
     sich geändert, Freigabe durch das Büro erforderlich"). Resolving it needs a separate, explicit decision.
6. Document checks: the stored bytes verify (SHA-256, size) and are below the zvoove limit (9.9 MB).
7. Duplicate prevention (next section).

## Duplicate prevention and reconciliation

- Ledger `belehrung_pe_exports`: `UNIQUE(document_id)`, so a second row for a document cannot exist. Every transition is
  a SECURITY DEFINER function with a claim token (`pending|failed -> in_flight -> exported`); 8 concurrent claims yield
  exactly one winner (integration test).
- Before any upload the employee's **complete** document list is read (zero-based paging, every page, fail closed:
  `employee-document-list.ts`). Same-named files (the name carries 8 hex of the SHA-256) have their **content read and
  hashed**; exactly one byte-identical file is **adopted** instead of uploading again. Same name but different bytes, or
  two identical copies: `reconciliation_required`, never re-sent.
- The adapter then uploads, **reads the file back**, and compares the SHA-256. A transport timeout or an unclear
  response is reconciled by the before/after diff of the complete list; anything it cannot confirm is
  `reconciliation_required` forever (no automatic re-send).
- `failed` means the upload certainly did not happen (list unreadable, rejected before persisting); it is retried up to
  5 attempts. A claim older than 10 minutes becomes `reconciliation_required` (`stale_claim`): the worker may have died
  after the upload.
- A `reconciliation_required` row resolves automatically only when exactly one byte-identical remote file is found (or
  the file identity recorded by the uncertain upload is read back byte-for-byte). Otherwise it waits for manual review
  in zvoove, and nothing is uploaded.
- If recording a success fails, the claim goes stale and the sweep turns it into `reconciliation_required`, which then
  resolves on the identical copy: a recording failure can never cause a second upload.

### About the "25 files" limit

`verifyRemoteDocumentPresence` (used by the applicant document export) compares the **content** of at most 25 listed
files and otherwise answers "unknown", so for employees with many payslips it can never conclude. This job does not use
it: it filters the complete list by the file name (which contains the SHA-256 prefix) and hashes only those candidates
(at most 5), so an employee with hundreds of documents is not blocked. The complete list read itself is capped at 50
pages x 40 records (2000); beyond that the upload fails closed (`preread_list_too_many_pages`).

## X-MANDANT-ID

Investigated, **not required, not sent**. The OpenAPI document (both copies, 22 Sep and 28 Oct) declares the header on
every operation as optional (`required` unset, plain string, no description) and states that the **OAuth2
client-credentials** flow "needs to send an additional X-MANDANT-ID" (the API intro says `X-CUSTOMER-ID`: the two
documents disagree on the name). PowerPeople authenticates with a **reference key** (bearer), which is scoped to one
customer (see `lib/zvoove/http-client.ts`), and every production read and write so far works without the header. No
tenant value exists in this repository and none was invented. If the first controlled upload were to answer
401/403/404 for an otherwise valid employee, ask zvoove before adding any header.

## Audited policy

Two immutable event types in `belehrung_pe_policy_events` (no update, delete or truncate), each recorded only with an
exact approval sentence, the actor's name and the database clock. The internal route has no individual login: this is a
tamper-evident record of the decision, not an identity check.

```bash
node scripts/belehrungen/pe-policy.mjs status
# prints the sentence to pass; nothing is written without --statement
node scripts/belehrungen/pe-policy.mjs cutoff --at 2026-12-01T06:00:00Z
node scripts/belehrungen/pe-policy.mjs destination --category <Dokumentenart-Kürzel>
node scripts/belehrungen/pe-policy.mjs cutoff --at 2026-12-01T06:00:00Z --by "<name>" --statement "<that sentence>"
node scripts/belehrungen/pe-policy.mjs destination --category <code> --by "<name>" --statement "<that sentence>"
```

`status` also shows the ledger counts and whether the switch is on. The tool writes only to PowerPeople's own tables.

## Office

The Belehrungen employee detail page shows "Übertragung in die Personalakte (zvoove)" below the completion PDF card,
**independently of the OSH block**: not queued (before the cutoff or not enqueued), waiting for employee, pending,
blocked (identity / transition / document), in flight, exported (with time), failed (retrying), manual check required.
`Öffnen` / `Herunterladen` of the PDF work in every state.

## Still open (must be answered before the first live upload)

1. **Which `DocumentCategoryId` is the Personalakte?** The API has no listing of Dokumentenarten
   (`global.dokumentenarten.ckuerzel`); `GET /v1/documents/groups` is a different taxonomy (filter only, not settable on
   upload). The owner must name the code (how a manually filed Belehrungsnachweis looks in zvoove).
2. **The employee upload has never run live.** To verify in a controlled test on one dedicated test employee: the file
   appears in the v5 list, its reported file name equals the uploaded name (the duplicate check depends on it), the
   content read-back works, how `CreatedAt` is interpreted, and what `Description` shows.
3. **Candidate-to-employee transition evidence.** How an operator records that a candidate-id Personalnummer legitimately
   became a payroll number; until then those rows stay blocked.
4. **Backfill.** Whether and under which policy historical PDFs should ever be uploaded.
5. **`ValidFrom`/`ValidTo`** semantics for this document type.

## Activation runbook (nothing below has been run; each step needs explicit approval)

1. Merge the PR; apply migration `20261120140000_belehrung_pe_exports.sql` (additive: two tables, functions; the deployed
   application ignores them); deploy the application. The switch stays unset.
2. Set `BELEHRUNGEN_PE_CRON_SECRET` and `BELEHRUNGEN_PE_OPERATOR_SECRET` (two different values) in `.env.local`, restart.
3. Owner answers open question 1. Record the destination: `pe-policy.mjs destination ...`.
4. Controlled live test on the dedicated test employee (open questions 2 and 5): record a cutoff just ahead of a test
   completion, set the switch, run the job **once by hand**
   (`curl -X POST -H "Authorization: Bearer $BELEHRUNGEN_PE_CRON_SECRET" http://127.0.0.1:3000/api/internal/belehrung-pe-export/run`),
   read the result in zvoove, record the findings here. Needs a database backup first and the owner's explicit go-ahead.
5. Decide open question 3 (transition) and 4 (backfill) as separate changes.
6. Only then install the timer (`deploy/systemd/README-belehrung-pe-export.md`). Stop it with
   `systemctl disable --now powerpeople-belehrung-pe-export.timer`, or unset the switch and restart (immediate).
7. Monitor the job summary (`exported`, `adopted`, `failed`, `reconciliationRequired`, `blockedIdentity`) and the Office
   status line; every `reconciliation_required` row needs a manual look in zvoove.

## Tests

Unit: job (gates, policy, identity, duplicates, reconciliation, field set, independence from OSH), routes, status labels,
adapter fields, list reader file names, systemd units. Integration (local Supabase): policy rules and immutability, no
backfill, state machine, concurrent claim, privileges. E2E: finalizing the PDF enqueues nothing without a cutoff. No test
talks to the real zvoove.
