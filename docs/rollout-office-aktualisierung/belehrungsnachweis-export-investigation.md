# Belehrungsnachweis → zvoove: current behaviour (investigation only)

Based on main `e16aa91` (code only; no production access, no zvoove call, no behaviour change). The PDF export is the
"completion export" (BEL-CX, ledger `belehrung_completion_exports`). It is separate from the OSH export, which sends
dates (not a PDF) to `POST /temp-staffing-de/v1/employees/{id}/osh` under its own gate `BELEHRUNGEN_OSH_EXPORT_ENABLED`.

1. **Generation.** When the employee confirms in `submitBelehrungenAction` (`app/belehrungen/actions.ts:87-115`), the
   `after()` hook runs `runCompletionRecovery({limit:5})` → `generateCompletionDocument`
   (`lib/belehrungen/completion/service.ts`: claim lease, render, upload to private bucket
   `belehrung-completion-documents` with `upsert:false`, SHA-256 read-back, `finalize_belehrung_completion_document_v2`).
   Backup: 5-minute timer `powerpeople-belehrung-completion-documents`; Office can retry. Table
   `belehrung_completion_documents`: pending → generating → finalized | failed, 5 attempts with backoff; a finalized row is
   immutable and never regenerated. Without Personalnummer/source no PDF is produced (`identity_unavailable`).
2. **Automatic or manual.** Automatic: `runCompletionExportJob({limit:3})` in the same `after()` block
   (`actions.ts:108`) plus the 5-minute safety-net timer `powerpeople-belehrung-completion-export`. Manual: Office can
   retry a failed/blocked_identity export (`retryBelehrungCompletionExportAction`) and download the PDF (Office and Lohn);
   there is no button that uploads a PDF to zvoove directly.
3. **Destination.** The candidate's existing **PE Kontakt** (same Kontakt as the Einreichungsnachweis; created only when
   none exists, using `ZVOOVE_CONTACT_OPERATOR_ID`). **Candidates only**: for an employee nothing is uploaded and the row
   becomes `blocked_employee`. No employee or Personalakte adapter is involved.
4. **Endpoints** (`lib/zvoove/outbound/candidate-document-adapter.ts`): `GET /temp-staffing-de/v1/candidates/{id}/contacts`,
   `POST /temp-staffing-de/v2/candidates/{id}/contacts` (only if no PE Kontakt), `GET …/v2/candidates/{id}/contacts/files`,
   `POST …/v2/candidates/{id}/contacts/files` (multipart, `ContactId`, `FileType=File`), read-back
   `GET /temp-staffing-de/v1/documents/{contactId}/{contactDbId}/content`.
5. **Triggers.** Submit action and Office retry (event); timer `OnCalendar=*:0/5` calling
   `POST /api/internal/belehrung-completion-export/run` with `BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET`. The job sweeps stale
   claims (10 min), enqueues missing rows since the sweep date, processes up to 10 due rows; no-op when the gate is off.
6. **Employee not (yet) in zvoove.** No `zvoove_links` row → `blocked_identity` (`identity_no_link`, needs Office retry).
   Link without resource id → back to `pending` (`link_not_ready`), 30-minute wait, attempt not consumed. Identity
   mismatch/unverified → `blocked_identity`. zvoove unreachable → `failed` (retry). Converted to employee → `blocked_employee`
   (terminal, no Office retry).
7. **Failures/retries.** Statuses `pending, in_flight, exported, blocked_employee, blocked_identity, failed,
   reconciliation_required`. A claim consumes an attempt (max 5 upload / 6 reconcile); `failed` backoff 10/30/120/360/720
   min and means the write certainly did not happen; uncertain upload/read-back → `reconciliation_required`, which only
   re-reads and adopts a byte-identical remote copy (never uploads, "not found" never releases). Idempotency: one row per
   document, claim token, remote duplicate check before every upload, deterministic filename
   `Belehrungsnachweis_<date>_<sha8>.pdf`; zvoove has no idempotency key or DELETE. Office retry only for `failed` and
   `blocked_identity`.
8. **Enabled in production?** Gate: env `ZVOOVE_COMPLETION_EXPORT_ENABLED === "true"` (default OFF); needs
   `BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET` (unset → route 503); `ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM` unset → only the
   last 2 days are swept. Unit files exist in `deploy/systemd/` (not proof of installation); migration
   `20261120160000_belehrung_completion_exports.sql`. **Verifiable from the repo:** code, migration, units, default OFF.
   **Not verifiable without production access:** live `.env.local` flag/secrets, whether the timer is installed, whether the
   migration is applied, ledger contents. Production state is therefore unknown from the repo; an earlier session note said
   it shipped gated OFF.

**Observations (facts only):** docs say the export runs "right after finalization" while code only enqueues there and the
submit action's `after()` runs the export; `queueAndExportCompletionDocument` has no production caller; employees are never
exported (`blocked_employee` terminal); the export flag/secret are missing from `.env.example`; rows are queued while the
flag is off, so activation exports the backlog (except converted employees); older documents need the backfill date.
