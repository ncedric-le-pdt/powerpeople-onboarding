# Belehrungsnachweis -> zvoove candidate PE Kontakt (BEL-CX)

The finalized Belehrungsnachweis PDF is attached to the applicant's **existing PE Kontakt in zvoove**, next to the
Einreichungsnachweis, for **candidates only**. It supersedes the employee-file design of BEL-P9 (PR #160), which is
not needed: business decision, not reopened here.

## Flow

1. The applicant confirms; the submission is recorded (unchanged).
2. After the response (`after()`), the completion PDF is generated (unchanged, `lib/belehrungen/completion/service.ts`).
3. **Event:** `generateCompletionDocument` finalizes the document and, in the same call, queues exactly one ledger row
   (`belehrung_completion_exports`, UNIQUE per document). The same background task then runs the export
   (`runCompletionExportJob`). No timer is involved, so there is no wait. Office sees the PDF as before; the
   applicant's success never depends on zvoove.
4. Safety net: the loopback route `/api/internal/belehrung-completion-export/run` (timer every 5 minutes) releases
   stale claims, queues finalized documents that lost their row (last two days, or from
   `ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM`), and processes what is due.

## Per row (`completion-export-service.ts`, all steps fail closed)

1. Atomic claim (one worker per row, an attempt is consumed, no DB transaction is open during zvoove calls).
2. The completion document is finalized and equals the ledger's SHA-256 and size.
3. The stored link is resolved by `resolvePersonalnummerIdentityCore` against the **live** zvoove record.
4. `checkCompletionIdentity` must answer exactly `match`. `transition_evidence_required`, `mismatch`, `not_recorded`,
   `no_link` block with a closed reason; nothing bypasses them.
5. A **confirmed employee** is never uploaded to: row `blocked_employee` (terminal), no employee endpoint, no new Kontakt,
   the link is not touched. A read failure is a retryable `failed`, never an employee verdict.
6. The PDF is loaded from private storage and its size and SHA-256 are verified.
7. The candidate's files are read; a byte-identical copy is **adopted**. An unreadable listing sends nothing.
8. `upload_started_at` is recorded, then the established candidate adapter (`exportDocumentToCandidate`) picks the
   existing PE Kontakt (same choice as the Einreichungsnachweis: Thema "PE" first, else lowest id; creates one only if
   none exists), uploads with the deterministic `completionExportFilename()` and reads the file back.

Same-id fallback: the identity core resolver may find the converted record at the same numeric id. For a link whose
Personalnummer is the candidate id this confirms only the id, so the authoritative completion check (step 4) runs before
the employee verdict; either way nothing is uploaded for an employee.

## Reliability

| Concern | Mechanism |
|---|---|
| duplicate trigger / second worker | UNIQUE document row; atomic claim token; only the holder can mark, finalize or settle |
| duplicate upload | remote read + exact-match adoption before the write; one POST per claim; never re-sent after an uncertain result |
| ambiguous response / readback failure | `reconciliation_required`; only a READ-ONLY reconcile claim may adopt a verified remote copy; "no match" never releases it |
| worker crash | stale sweep: upload never started -> `pending`; started -> `reconciliation_required` |
| transient failure | `failed` with backoff 10/30/120/360/720 min, bounded at 5 attempts, then Office retry |
| zvoove down at submission | nothing is lost: row stays queued and retries |
| closed gate | rows are queued, zvoove is never touched (`ZVOOVE_COMPLETION_EXPORT_ENABLED` unset) |

## Office

The employee page shows a "Belehrungsnachweis in zvoove" card: Ausstehend / Wird übertragen / Erfolgreich übertragen /
Nicht übertragen – Mitarbeiter:in / Identitätsprüfung fehlgeschlagen / Übertragung fehlgeschlagen, with last attempt,
success time, a closed German reason and, for `failed` and `blocked_identity` only, "Übertragung erneut versuchen".
The retry re-queues through a branch-checked database function and the worker repeats every check. No
Personalnummer, storage path or raw zvoove response is shown. The PDF download in Office and Lohn is unaffected.

## Not in scope

Employees (no upload), OSH (date-only sync unchanged), reminders, the 12-month renewal, candidate discovery (timer stays
disabled), the Einreichungsnachweis export.

Deployment: see `deploy/systemd/README-belehrung-completion-export.md` (migration first, gated off, explicit activation).
