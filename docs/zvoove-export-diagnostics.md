# zvoove export diagnostics

How a failed zvoove call during an export (identity read, document upload, reconciliation) shows up in the logs, and what is and is not known about zvoove's API. Diagnostics only: nothing here changes an export outcome, a timeout, a retry or a backoff.

## Log events (stderr / journal)

All fields are built from closed vocabularies or validated numbers and identifiers (`lib/zvoove/failure-fields.ts`). Never logged: applicant, candidate or document identifiers, Personalnummer, filenames, MIME types, checksums, document bytes, headers, credentials, raw response bodies, ProblemDetails `detail` text.

| Event | When |
|---|---|
| `zvoove_identity_read_failed` | The identity GET failed (`zvoove_read_failed`). |
| `zvoove_document_read_error` | Kontakt lookup or file listing failed before an upload. Nothing was written. |
| `zvoove_document_write_error` | A Kontakt create / file upload failed (429, 5xx, timeout, network error, other). `ambiguous` says whether the write may have landed. |
| `zvoove_document_write_rejected` | Same, for HTTP 400 (established event name). |
| `zvoove_reconciliation_summary` | An ambiguous write was reconciled: `outcome` confirmed / unresolved, and for unresolved a `reason` (below). |
| `zvoove_document_list_folded` | A complete employee document list had more rows than files (one row per file and document group). Counts only: `rows`, `files`, `multiGroupFiles`. |
| `zvoove_document_readback_unconfirmed` | The upload answered with a file identity but the stored content was not confirmed. |
| `zvoove_presence_check_unknown` | A pre-retry or recovery presence check could not decide, with the underlying failure. |
| `zvoove_document_export_failure` | Final non-success outcome of one document write (now also for employees). |

Common failure fields: `errorCode`, `httpStatus`, `durationMs` (until failure or response headers), `timeoutMs` (the timeout that bound the call), `retryAfterSec` (parsed, capped at 24 h, never waited on), `traceId` (response header or ProblemDetails `traceId`, only if it matches `^[A-Za-z0-9|:._-]{1,128}$`), `problem` (the existing sanitized summary).

Correlation: `correlationId` is the export attempt UUID (same as in `zvoove_identity_read_failed`), plus `documentType` (closed slug) and `unit` (ordinal of the document in the run). No document id is logged; join through the attempt.

Reconciliation `reason`: `relist_failed`, `zero_new_after_rechecks`, `multiple_new`, `checksum_mismatch`, `verify_unreadable`. Every one still ends at `reconciliation_required`.

## What a failed document-list read leaves in the database

A `file_listing` failure of the employee path persists, on its `applicant_zvoove_document_exports` row: `error_code`, `error_http_status` (only for an HTTP failure) and `failure_detail`, which names the list invariant that broke. `failure_detail` is a closed vocabulary (database check constraint, same list as `ListIssue` in `lib/zvoove/failure-fields.ts`): `page_failed`, `invalid_page`, `metadata_inconsistent`, `count_mismatch`, `duplicate_records`, `conflicting_duplicate`, `too_many_pages`, `uncomparable_records`. It is never free text and never a response value. Rows written before it existed keep `null`; a success row can never carry one.

## What zvoove documents publicly (reviewed 2026-10-20)

Facts, from zvoove's public pages:
- API keys are created in the zvoove Hub (Kundenbereich > Service > API-Schlüssel); the key documentation lives there, behind login.
- Plans include a base quota of API calls; more call packages can be booked; the Hub shows available and used calls.
- zvoove Recruit exposes Swagger at `<tenant URL>/swagger` after login.

Not stated anywhere public: rate-limit rules, `Retry-After`, request/trace identifier headers, idempotency keys, upload status endpoints, the meaning of a 504 for a POST, file-list paging.

The authoritative contract is the OpenAPI spec available to the customer in the Hub. It is not in this repository.

## Assumptions (not verified against zvoove)

- A 429 may carry `Retry-After`; it is read if present, never required.
- A request id may arrive as `X-Request-Id`, `X-Correlation-Id`, `X-Trace-Id`, `Request-Id` or `traceparent`; ASP.NET ProblemDetails `traceId` is read from the body. None is guaranteed.
- No idempotency or upload-status mechanism is known, so confirmation after an uncertain upload stays: list files, download, compare SHA-256 (`lib/zvoove/outbound/document-presence.ts`). A 504 is treated as "outcome unknown", as before.

To close the gaps, check the Hub OpenAPI spec for: rate-limit section, `Retry-After`, trace headers, an idempotency header, document metadata or status endpoints, paging on the file lists.

## The employee document list: rows, files and document groups

`GET /v5/employees/{id}/documents` returns one row per file and document group. Observed 2026-11-24 on a converted employee: `totalRecords` 9 = nine rows, eight distinct `(contactId, contactDbId)` pairs; the two rows of the repeated pair differed only in `documentGroupId` and `documentGroupName`. `contactDbId` was one tenant-wide value, so `contactId` carried the file identity. That is observation, not a documented guarantee, and the code does not rely on it.

`employee-document-list.ts` validates paging on raw rows (page echo, per-page row counts, `totalRecords`), then folds rows into files by the pair:

| Repeated pair | Result |
|---|---|
| all fields except the three document-group fields equal, group memberships differ | one file, all memberships kept in memory (`groups`, never persisted, no export decision reads them) |
| any other field differs (file name, createdAt, billing period, a field the code does not model) | `conflicting_duplicate`: the whole read fails |
| identical including the group (the same row twice) | `duplicate_records`: the whole read fails |

A failed read never returns partial data; before an upload that means no upload, after an uncertain upload `reconciliation_required`. Folding cannot confirm or release anything: a success still needs exactly one NEW pair whose downloaded content matches the SHA-256 that was sent, and an upload that shares a pair with an existing file shows as zero new files (`reconciliation_required`, no second upload).

## Applicants whose earlier exports went to another zvoove target (conversion guard)

`zvoove_links` holds ONE row per applicant, for the current target; when a Bewerber becomes a Mitarbeiter the row is updated and keeps no history. The history that does persist is where each export attempt (`applicant_zvoove_export_attempts.resolved_resource_type` / `resolved_zvoove_resource_id`) and each document export (`applicant_zvoove_document_exports.resolved_resource_type` / `resolved_resource_id`) was resolved.

`hasExportEvidenceOnAnotherTarget` (`document-export-rpc.ts`) answers true when any such row of the applicant is not the current target (another type, or the same type under another id). Whether the earlier export succeeded, and which document it concerned, does not matter. It fails closed: a read error, or a result as large as its read limit, answers true.

For such an applicant the document phase runs the content comparison (the same list + SHA-256 check used for a retry after an uncertain upload) before EVERY first upload, including documents that were never sent before:

| Comparison result | Effect |
|---|---|
| a byte-identical file is on the current target | recorded as `exported` (adopted); nothing is uploaded |
| every listed file was read and none matches | the upload proceeds, and the adapter still verifies it by SHA-256 |
| list unreadable, inconsistent, over 25 files, a file unreadable, a listed row without a usable file identity (`uncomparable_records`), or time budget used up | nothing is uploaded; the document stays retryable |

The same list requirement (`requireComparable`) applies to every comparison made by the export phase, for any applicant. When the cause is the list itself and was observed, the failed attempt is recorded at stage `file_listing` with its code, status and `failure_detail`; it does not count as an upload attempt.

Not detectable: a conversion that left no export evidence on another target (for example files an Office user attached in zvoove by hand, or an export before attempts were recorded). Those applicants are not guarded by this rule.

## Investigating an uncertain upload without retrying

1. Read-only SQL on `applicant_zvoove_document_exports` (status, error_code, error_http_status, failure_stage, file_size_bytes, created_at, reconciliation_outcome).
2. Search the journal for the export attempt UUID; the events above show the trigger, the reconciliation reason and any 429/5xx on the follow-up reads.
3. Have Office check the Kontakt files in zvoove.
4. Only then use the existing Office "search" action (read-only GETs); "attest absent" only after a manual zvoove check.
