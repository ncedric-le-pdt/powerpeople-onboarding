# Package 1: Office Aktualisierung, Lohn search/Aktualisiert, archive lifecycle

Migration: `supabase/migrations/20261121090000_office_activity_archive_lifecycle.sql` (additive; its timestamp is later than the TASK3 and
Package 2/3 migrations `20261120140000` and `20261120150000`, so there is no collision).
Nothing is activated: `auto_archive_enabled`, `retention_handoff_enabled` and `retention_deletion_enabled` stay `'false'`.

## Aktualisierung queue
`internal_office_document_issue_rows` is the single definition behind `office_get_document_update_queue`, the preview
and the retention assessment. One row per actionable issue: `missing` (applicable, never uploaded), `requested`,
`rejected_by_office`, `rejected_by_lohn`, `review` (uploaded after submission / after a request or rejection).
Waived ("Nicht erforderlich") requirements, accepted documents and issues older than a manual "Erledigt" never appear.
Applicability is `internal_document_applies`, tested against the TypeScript `deriveApplicableDocumentRequirements`
for the whole input matrix (`office-activity-archive-lifecycle.test.ts`). `internal_requirement_manually_closed` now also
considers Lohn rejections (`lohn_document_checks.checked_at`), so an old Erledigt cannot hide a newer Lohn rejection.
Archived applicants leave the queue (they stay in Archiv); meaningful activity reactivates them.

## Office activity (inactivity clock)
Event types are the table `applicant_office_activity_event_types` (the ledger's foreign key makes any other event
unrecordable). Recorded by triggers on `applicant_documents` (upload, Office approve/reject),
`lohn_document_checks`, manual `office_missing_documents_request` reminders, answered information requests and Office
staff corrections, plus restore. Belehrungen tables, views, polling, automatic reminders and `updated_at` are not hooked.
`lohn_document_approved` and `restored` reset the clock but do not reactivate.
`internal_office_last_activity` = greatest(ledger, history derived from the same source tables).

## Archive lifecycle
`office_archive_applicant` (mandatory reason, branch checked, refuses while an export is in flight), `office_restore_applicant`,
`internal_reactivate_applicant`; all close periods through `internal_close_archive_period`. History is append-only in
`applicant_archive_events` (`archived` / `restored` / `reactivated`, reason, trigger event). Concurrency: the activity
recorder takes `FOR NO KEY UPDATE` on the applicant row, the archive job `FOR UPDATE SKIP LOCKED` plus a re-check.

## Automatic archive and retention
Auto-archive: latest successful export (success/already_current) and `office_inactivity_archive_days` (5) × 24h of no
Office activity after the later of export and last activity; ambiguous history is skipped. Retention handoff: archived
current period ≥ 30 days → one `applicant_retention_handoffs` row per period (`ready_for_review`, `blocked_hold`,
`blocked_export`). `internal_retention_deletion_gate` is the only gate a future deletion may use; **no deletion function exists**.
Holds live in `applicant_retention_holds`.

## Historical preview and proposed backfill policy
Run `docs/package-1/historical-preview.sql` (read-only). Proposal, needing owner approval: (1) review the preview,
(2) enable `auto_archive_enabled` only after the migration has been live for at least 5 days, so triggers have recorded
activity, (3) first enabled run with a small batch (`p_batch_size`) against the evaluate output, (4) ambiguous
applicants (verified document without `verified_at`, no ledger) stay manual, (5) no mass archive: the batch limit is 500
per run.

## Production activation (owner approval each)
1. Apply the migration (backup + preflight as in `docs/task3-rollout`). 2. Deploy the app. 3. Run the preview.
4. `update applicant_lifecycle_settings set value='true' where key='auto_archive_enabled'` (job timer from TASK3 runbook).
5. Optionally `retention_handoff_enabled='true'` and schedule `internal_run_applicant_retention_handoff`.
6. Deletion stays disabled; it needs its own design and approval.

## Operator notes

- `export_archive_days` (from the earlier automatic-archive migration) is no longer read. The inactivity window is `office_inactivity_archive_days` (default 5). Change that one; editing `export_archive_days` has no effect.
- **Export currency (automatic archive only).** Besides the inactivity window, automatic archiving needs proof that the last covering export still represents the applicant's data (`internal_applicant_export_currency`, checked at selection and again inside `internal_archive_applicant` for the `auto_export` source, which returns `export_not_current`). Evidence reused, no new identity mechanism: `applicant_profiles.updated_at` (the staff-edit form version), `applicant_change_events`, document upload/verify/reject timestamps, against the `created_at` of the latest finished export attempt (a full-scope attempt covers profile data and documents, a `documents_only` attempt covers documents). A redundant failed retry with unchanged data does not block; changed data after the last covering export (failed, never retried, or unproven) blocks; pending, `verification_failed`, unresolved `partial_success`, no profile row, or no full-scope coverage block. A manual Archivieren stays an explicit Office decision and is not gated by currency. Manual reconciliation of a document export counts as Office activity, so resolving an old partial export restarts the 5×24h clock.
- Because the preview now has an `excluded_export_not_current` count, check it before enabling `auto_archive_enabled`: those applicants stay active until a newer export covers their data.

## Package 1b: Archiv / Retention review (migration `20261122090000_archive_retention_review.sql`)

Additive on top of the migration above; all three lifecycle flags stay `false`.

**Automatic archiving is blocked by unresolved Office work** (migration `20261124090000`): an applicant with an open document issue (`internal_office_open_issues`), an information request still awaiting or answered but not resolved, or the Aktualisierung workflow status `missing_info_requested`/`supplied` is not due until Office resolves it (`internal_applicant_has_open_office_work`). The export-currency and 5×24h rules, the batch limit and the job body are unchanged. The historical preview reports it as `excluded_open_work`.

**Archive page.** Two count boxes, plain links (`?view=archive` default, `?view=retention`): *Archiv* counts every archived applicant, *Retention* those whose CURRENT archive period reached the threshold (`retention_handoff_days`, default 30, counted from `applicant_archives.archived_at`, never the submission date) and who still have an unresolved issue. Retention is a subset of Archiv, not separate storage. Boxes, tables and the sidebar badge read one database scope (`internal_archive_scope`), branch-scoped, with the same search/outcome filter, so a count always equals its table. No polling: the sidebar badge is read once per request.

**Unresolved issue** (`internal_office_open_issues`): a missing / requested / rejected (Office or Lohn) / awaiting-review document under the existing applicability, waiver and Erledigt rules, or an answered information request that Office has not resolved. A workflow status such as "In Nachreichung" alone is not an issue.

**Live first, persisted by the job.** A newly eligible case is visible in Retention (box, table, badge) without any job or flag. The retention job (flag `retention_handoff_enabled`) additionally writes one `applicant_retention_reviews` row and one system hold (`applicant_retention_holds.kind = 'retention_review'`) per archive period; repeated runs never duplicate them. If every issue disappears the job closes its own review (`resolution_kind = 'system'`) and releases its hold.

**Prüfung abschließen** (`office_resolve_retention_review`): authorized Office user of the branch, mandatory note (≤ 500 characters), recorded actor and time, serialized per applicant (concurrent completions record once). It works even when documents are still missing, keeps the applicant in Archiv, removes it from the outstanding Retention queue and releases only the system hold of that review. Legal holds are never touched, and completing a review never authorizes deletion (the gate still needs a handoff, no hold, no export in flight and `retention_deletion_enabled`). A closed review is immutable history and is shown under "Abgeschlossene Prüfungen" in the Archiv table.

**Restore / reactivation** closes the review of that period (`closed_by_restore`) and releases only its system hold; nothing is deleted. A later archive is a new period with a new 30-day clock.

**Deletion gate** (`internal_retention_deletion_gate`) now also fails closed with `retention_review_open` for any outstanding review, live, even if the job never created a review or hold. No deletion function exists.

## Package 1c: Löschprüfung box (migration `20261123090000_archive_deletion_review_view.sql`)

Functions only, no table or column changes; all three lifecycle flags stay `false`. Adds a third Archive box next to Archiv and Retention: `?view=deletion_review`.

**Löschprüfung** = archived applicants whose retention handoff of the CURRENT archive period is `ready_for_review` AND who, at read time, have no unresolved issue (documents or answered information requests), no active hold (legal or system) and no export in flight. Retention and Löschprüfung are subsets of Archiv and never overlap (Retention needs an unresolved issue, Löschprüfung forbids one). Branch-scoped, same search/outcome filter as the other boxes; the box and the table read one scope (`internal_archive_scope`).

**`ready_for_review` is review material, never a release to delete.** There is no delete action, API or schedule in this view; the deletion gate is unchanged and still needs `retention_deletion_enabled` (off), a handoff, no hold and no export in flight.

**How handoffs are generated and kept fresh.** Only the retention job (flag `retention_handoff_enabled`) writes handoffs, one per applicant and archive period, so with the job off the box is empty. Before this change the persisted status was refreshed out of a blocked state but never into one, so a hold or issue appearing after `ready_for_review` left a stale "ready". Now: (1) the box re-validates every condition live on each read and cannot show a stale applicant, and (2) the job refreshes the persisted status in both directions.

**Decision recorded:** an applicant whose Retention review was closed by Office while documents are still missing is NOT in Löschprüfung (unresolved issues remain). It stays in Archiv only until the issues are resolved.

**Selection interface (no deletion).** The Löschprüfung table has a checkbox per applicant, a "select all on this page" checkbox, a selected-count and a visible **Löschen (n)** button that is permanently disabled with the explanation that deletion is not available yet. Nothing is wired to the button: no handler, request, server action, confirmation or backend exists, and `retention_deletion_enabled` stays off. Selection can only contain ids the server rendered for this branch and page (the list is branch-scoped and eligibility-validated in the database) and is dropped when the page or filter changes, so it cannot bypass branch permissions or eligibility. It is built from two reusable pieces, `useRowSelection(ids)` and `BulkActionBar` (`components/office/`), so a future, separately authorized deletion workflow plugs into the same selection and must still re-validate the ids on the server; implementing deletion needs its own ticket.
