# Übertragungsfehler: "Erledigt" (manual resolution)

Migration `20261206095000_belehrung_transfer_error_resolution.sql`. Additive; no data is changed by applying it.

## What it does
An Administrator can close one transfer error in Office > Belehrungen > Übertragungsfehler with a mandatory reason
(1-500 characters) after a confirmation dialog. The tab now lists two kinds, shown in a **Typ** column:

| Typ | Ledger | Listed when status is |
|---|---|---|
| OSH-Termine | `belehrung_osh_exports` | the existing monitor rules (failed, reconciliation_required, blocked, mapping missing/invalid, identity changed) |
| Belehrungsnachweis (PDF) | `belehrung_completion_exports` | failed, blocked_identity, blocked_employee, reconciliation_required |

## Resolvable / never resolvable
* Resolvable: `failed`, `reconciliation_required`, a blocked completion document, a `pending` OSH record that carries a block reason.
* Never: `exported`, `in_flight`, already resolved, and ordinary `pending` records (including ones listed only because a
  mapping or employee is still missing: they resolve themselves).

## Semantics
* New terminal status `manually_resolved` on both ledgers. It is **not** `exported` (no zvoove id, no `exported_at`).
  No claim / list-due / finalize / settle / sweep / retry function matches it, so no automatic or manual retry and no
  stale-claim recovery can touch it. Original error code, attempts, block reason are kept on the row.
* Audit: `belehrung_transfer_resolutions` (insert-only; who, when, why, previous status/error/attempts, branch).
* The applicant's operational outcome is untouched. A manually resolved transfer is not a manually resolved applicant.
* Counters and lists (Office and Lohn) read `internal_belehrung_transfer_errors`; a resolved row leaves both.
* Historical views show "Manuell erledigt" (OSH status, completion card, Belehrungen detail page list with reason, person, time).

## Authorization
`office_resolve_belehrung_transfer_error` (service_role only): Administrator (`internal_office_actor_is_admin`), branch =
the server-selected branch compared with the record's applicant branch, one `P0002` for unknown/other-branch records,
`42501` for non-admins and deactivated accounts. The server action takes role, user and branch only from the verified session.
Office and Lohn accounts have no resolution permission; Lohn sees the same list and counter read-only.

## Concurrency
The function locks the ledger row `FOR UPDATE`. A worker claim is an UPDATE of the same row: either it committed first
(the row is `in_flight` and the resolution is refused) or it waits and then no longer matches. Covered by
`tests/integration/database/belehrung-transfer-error-resolution.test.ts`.

## Rollback
`docs/manual-resolution/rollback.sql` (shared with the lifecycle migration; manual, one transaction). It refuses when `manually_resolved` rows or audit rows exist: set those rows back by hand from `belehrung_transfer_resolutions.previous_status` and export the audit first. Not needed for deployment.
