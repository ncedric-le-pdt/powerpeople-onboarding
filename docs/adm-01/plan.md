# ADM-01 migration, audit and coordination plan

Baseline `b32a5f591fe94b489353af73ffe27e549b2f263b`. Status: M1 implemented and tested locally, in a pull request; not merged or deployed.
See also `rollout.md`, `provisioning.md`, `security-notes.md`, `audit.md`, `nine-functions.md`, `production-commands.md`.

## 1. Migration inventory and ordering

### M1 `20261129090000_office_admin_role.sql` (one transaction, apply with `psql -1`)

The role and the Administrator-only restriction ship together, so no state exists in which the role is present and Office can still resolve documents.

1. `office_users`: add `role text not null default 'office'` (`office`, `admin`) and `deactivated_at timestamptz`; drop `NOT NULL` on `branch`; check `office` has a branch and `admin` has none.
2. Privileges: `revoke all` on `office_users` from `public, anon, authenticated, service_role`, then grant exactly: `authenticated` select `(id, full_name, branch, role)`; `service_role` select `(id, full_name, branch, role, deactivated_at)`, insert and update `(id, full_name, branch)`. Nobody but the database owner can write `role` or `deactivated_at`.
3. Trigger: `anon`, `authenticated` and `service_role` may not insert, update or delete an `admin` row. Without it, the app key could re-point an admin row by updating `id`.
4. Own-row policy becomes `auth.uid() = id and deactivated_at is null`.
5. Helpers (no client or service grants): `internal_office_actor_in_branch(user, branch)` (active, and `admin` or that branch; null branch is always false) and `internal_office_actor_is_admin(user)`.
6. Replace the inline membership check in the 21 functions below.
7. `office_complete_document_requirement`, `office_set_document_not_required`: additionally require an active admin, else `42501`.
8. Selected-branch parameter for functions that derive the branch from the account: `staff_get_applicant_edit_state`, `staff_get_applicant_section`, `staff_list_applicant_changes`, `staff_update_applicant_profile`, `internal_staff_authorize`, `authorize_historical_receipt_generation` gain `p_office_branch default null`. Admin: required and must equal the applicant's branch. Office: if given, must equal the assigned branch. Lohn: ignored, behaviour unchanged. The default keeps the old application's calls working.
9. Staff change history: allow `actor_role = 'admin'`, derived in the database from the account, never from the caller; make `internal_office_last_activity` and `trg_office_activity_staff_corrections` count `admin` like `office`.
10. Re-assert no write grant on the completion and waiver tables.
11. Every created or redefined function: explicit `revoke all ... from public, anon, authenticated, service_role`, then grant `execute` to `service_role` only where the app calls it. Production default privileges are not relied on.

12. Audit columns `actor_role`, `actor_name`, `branch` on the two document-action tables, written by the two functions, which also lock the account row (`audit.md`).

Inventory of `20261129090000_office_admin_role.sql`: 1 table altered for accounts (`office_users`), 1 trigger with its function, 1 policy replaced, 2 helper functions, 1 check constraint widened (`applicant_change_events`), 2 tables extended with 3 columns and 1 constraint each, 34 existing functions redefined (6 of them with a new `p_office_branch` parameter), write privileges re-revoked on the 2 action tables. No data is changed. It is the only ADM-01 migration.

### M2 (rejected)

The trigger-based audit ledger was not approved and is not implemented. The wider audit infrastructure is deferred.

### The 21 functions

All switch to `internal_office_actor_in_branch`.

| Function | Branch compared today | Note |
|---|---|---|
| `internal_belehrung_assert_office_scope` | parameter | also covers claim, preview, e-mail correction, unknown-send resolution |
| `internal_information_request_assert_scope` | parameter | covers create, redeliver, resolve |
| `internal_staff_authorize` | derived from account | new parameter; Lohn path untouched |
| `authorize_historical_receipt_generation` | derived from account | new parameter |
| `zvoove_resolve_document_export_by_evidence` | derived from account | follows a branch-bound claim (`document-reconciliation-service.ts` `runRecovery`) |
| `zvoove_resolve_receipt_export_by_evidence` | derived from account | follows a branch-bound claim (`receipt-reconciliation-service.ts`) |
| `office_archive_applicant` | parameter | latest body in `20261128120000` |
| `office_claim_invitation_reminder` | parameter | |
| `office_complete_document_requirement` | parameter | admin only |
| `office_set_document_not_required` | parameter | admin only |
| `office_correct_applicant_email` | parameter | |
| `office_correct_zvoove_inbound_email` | parameter | |
| `office_dismiss_zvoove_inbound_candidate` | parameter | unrestricted for Office |
| `office_get_belehrung_invitation_targets` | parameter | |
| `office_list_belehrung_automatic_exceptions` | parameter | |
| `office_release_zvoove_inbound_candidate` | parameter | |
| `office_request_zvoove_invitation_resend` | parameter | |
| `office_resolve_retention_review` | parameter | no UI |
| `office_restore_applicant` | parameter | no Office UI |
| `office_set_applicant_operational_outcome` | parameter | unrestricted for Office |
| `office_suppress_applicant_onboarding` | parameter | unrestricted for Office |

### Acting-account check added

M1 adds the helper check to `office_verify_applicant_document`, `office_reject_applicant_document`, `office_reject_document_and_request_replacement`, `office_transition_applicant_workflow`, `office_record_applicant_export`, `office_record_batch_applicant_export` and `zvoove_export_acquire_claim`. All their application callers pass the session user. `office_record_document_reminder` is deliberately unchanged: it records an e-mail that has already been sent, so refusing it would only lose history. Functions that receive no actor are listed in `security-notes.md` section 4.

### Stale forms

A request resolves the branch once. Every record-targeting RPC compares the record's branch with it, so a form opened for branch A fails "not found" once B is selected. The paths that need work for this to hold for an admin are items 8 above, plus these application-level gates, which must keep using the effective branch and get tests: `sendInvitationAction`, `sendMissingDocumentsRequestAction`, document download (`loadOwnedOfficeDocumentRow`), Zvoove history (`isApplicantInOfficeBranch`), `executeManualOshExport` (`office_authorize_belehrung_osh_exports`), receipt and Belehrung completion retry.

## 2. Production verification needed from the owner

See `production-commands.md` (self-contained; nothing from this repository is needed on the server).

## 3. Audit

M1 extends the staff change history (`actor_role` may be `admin`) and adds attribution to the two document actions. See `audit.md`.

## 4. Rollout compatibility and rollback

See `rollout.md`.

## 5. Coordination with LCM-01

Owner decisions (2026-11-26): ADM-01 reserves `20261129*`; LCM-01 uses `20261130*` or later. The standalone Reminder 2 archive hold (`20261130000000_reminder2_archive_hold.sql`) is approved for implementation and local testing as an exception to the ADM-01-first order. It is **not** approved for merge or deployment. Its operational deadline is 30 November 2026, 03:30 UTC (04:30 CET).

LCM-01 must not redefine shared database functions from obsolete pre-ADM-01 authorization logic. A redefinition preserves: role checks; acting-account checks; deactivation checks; selected-branch enforcement; target-record branch validation; Administrator audit attribution; function signatures where applicable; explicit grants and revocations; existing Office and Lohn boundaries. A clean Git merge proves none of this; `office-authorization-guard.test.ts` must stay.

| Shared object | ADM-01 | Later LCM-01 work |
|---|---|---|
| `office_claim_invitation_reminder`, `office_request_zvoove_invitation_resend`, `office_reject_document_and_request_replacement` | redefined by M1 | base on the merged M1 body |
| `office_record_document_reminder` | not redefined | free to change; keep grants |
| `office_restore_applicant`, `office_resolve_retention_review` | redefined, grants kept | may revoke; ADM-01 tests do not depend on the grant |
| `internal_office_last_activity`, `trg_office_activity_staff_corrections` | redefined (`admin` counts) | keep `admin` |
| Archive and reminder functions of the hold | not touched | no conflict |

### Assessment of the standalone hold (file SHA-256 prefix `e1ed3614fd136efb`, uncommitted, checked 2026-11-26)

- Redefines `internal_applicants_due_for_auto_archive` and `claim_automatic_document_reminder`, adds `internal_applicant_reminder2_hold_until`. M1 defines none of them.
- Applied locally before M1 and after M1, all public function definitions and grants are identical.
- With the hold applied, `automatic-reminder-schedule-v2.test.ts` "claim: one per applicant, retry after failure, never again after sent" **fails** (the immediate retry after a failed Reminder 2 is refused); it passes without. LCM-01 confirmed on 2026-11-26 that this follows from its approved 12-hour wait and that it updates that test in its own change. ADM-01 does not touch the test.
- To be rechecked after it merges. Preflight section P1 then shows a different newest migration.
