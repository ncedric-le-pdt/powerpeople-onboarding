# "Nicht angetreten" / "Manuell erledigt": lifecycle, visibility, search

Migration `20261206100000_operational_outcome_lifecycle.sql` (applies after PR #196's `20261206090000` and this work's `20261206095000`). No data is changed by applying it.

**Depends on PR #196** (Lohn workflow restructure): it uses `internal_lohn_work_states` and `internal_lohn_completed_since`. Deploy #196 first.

## Investigation result (why applicants could not be found)
1. **Bewerber / dashboard.** Setting an outcome removes the applicant from the default Bewerber list and every dashboard box
   (by design: they are not active work). The only way back was the small "Verlauf" text link; the Bewerberstatus filter had no entry.
2. **Archiv.** Automatic archiving requires a successful direct zvoove export (`internal_applicants_due_for_auto_archive`).
   "Manuell erledigt" is only allowed while no such export exists, "Nicht angetreten" usually has none. So these applicants never
   reached Archiv, Aufbewahrung or Löschprüfung: they stayed in Verlauf forever.
3. Search: the Bewerber search suggestions looked at active applicants only.
4. Archiv, Aufbewahrung and Löschprüfung already had a "Ergebnis" filter (post-submission outcomes only).

## Two representations of "Nicht angetreten"
| | Table | Who | Ends when |
|---|---|---|---|
| post-submission | `applicant_operational_outcomes` (`nicht_angetreten`, `manuell_erledigt`) | submitted applicants (Manuell erledigt: zvoove-imported, no direct export) | never (permanent, audited) |
| pre-submission (older) | `applicant_onboarding_suppressions` | applicants who never submitted (`in_progress`, no export) | a submission deletes the row (applicant is active again) |

Both share the same lifecycle through `internal_applicant_effective_outcome`.
Pre-submission marks **can** enter the archive lifecycle with one extra condition: the applicant needs a profile with a branch,
because every Archiv list is branch-scoped through the profile; without one an archive row could never be found again. Those
applicants are **not** archived (not silently: preview section 3 counts them as `no_branch_excluded`).

## Lifecycle (existing mechanism, new eligibility rule)
1. Outcome recorded (`decided_at` / `suppressed_at` is the authoritative decision timestamp).
2. Visible and searchable in Bewerber through the status filter "Nicht angetreten" / "Manuell erledigt" (and Verlauf), found by name, also
   in the search suggestions (which show the outcome). Concluded applicants stay searchable until archived.
3. `office_inactivity_archive_days` (5) after the clock the existing job `internal_run_applicant_auto_archive` archives through the
   audited `internal_archive_applicant`, source `auto_outcome`. Safeguards re-checked under the applicant lock: still concluded, not archived,
   no unresolved partial export, no export in flight. Who is eligible depends on **ownership** (below).
4. Archived applicants leave every Bewerber, dashboard and Lohn queue; no outcome filter returns an archived applicant.
5. Archiv / Löschprüfung (Lohn area; Archiv belongs to Lohn) show the effective outcome (both representations) and filter by it.
6. The outcome row is never changed by archiving. Then the unchanged flow applies: **30 days from the archive timestamp** to Löschprüfung (PR #196's
   archive clock); deletion stays disabled (`retention_deletion_enabled` untouched).

## Ownership (Office-owned vs Lohn-owned)
| | Definition | Eligible for the outcome archive |
|---|---|---|
| Office-owned | not in a Lohn queue (`internal_lohn_work_states`): never exported to Lohn, incl. all pre-submission marks | decision clock + 5 days |
| Lohn-owned | exported, in a Lohn queue | **only** when Lohn state is `completed` ("Erledigt"), no open Office work, and 5 days after the **later** of decision and Lohn completion (`internal_lohn_completed_since`, which also carries PR #196's effective-date floor and applicant activity) |

A Lohn-owned concluded applicant that Lohn has not completed, or that still has documents awaiting Lohn review, is never archived by this rule; it stays in its
Lohn queue and stays searchable. Concluded applicants never carry outstanding requirements (those queries exclude outcomes), so the Lohn "Noch nicht hochgeladen"
state does not occur for them. The export-based rule function is **not redefined** here (PR #196 owns it and already excludes outcome applicants); the job loop
leaves concluded applicants to the outcome rule.

## Archive clock vs historical credit (PR #196)
`inactive_since` of an `auto_outcome` row = archive time − 5 days: the same clock the `trg_lohn_archive_clock` trigger gives `auto_export`/`manual` archives.
The decision timestamp only decides **when** an applicant becomes eligible, never how much Archiv time is credited. So an applicant decided long ago is archived and
then stays in Archiv for the full 30 days; **no existing applicant is moved to Löschprüfung (or any later stage) by this migration or its first run**.

## Reactivation
Applicant-originated activity after the decision restarts the clock (not archived at the old boundary); a submission removes a pre-submission mark;
an explicit Lohn restore restarts it (re-archived 5 days later, same as normal applicants). Office-side work never reactivates (lifecycle v2).

## Authorization / ownership
No new API-facing function. The five new functions are internal (no role may execute them). `office_list_applicants`, `office_list_archived_applicants` and
`internal_archive_scope` keep their signatures and grants. Office/Lohn archive ownership is unchanged (manual Office archive of an exported applicant is still refused).
Invitation and reminder suppression read the same tables as before.

## Rollout (production, existing active jobs: nothing has to be stopped)
PR #196 is deployed (migration `20261206090000`). Order: read-only preview and ownership preflight (below) -> `20261206095000` -> `20261206100000`.
Both migrations are ordered after #196's; `20261206095000` (transfer-error resolution) is independent of it.

### 1. Read-only checks (no data change; run now)
Both files are in the repository; run them from a checkout containing the PR head (`<commit>`), on the production host. `PGOPTIONS` forces a read-only session in addition to the files' own setting.
```bash
# integrity of what is executed
git show <commit>:docs/manual-resolution/phase-a-prod-verification.sql | shasum -a 256
git show <commit>:docs/manual-resolution/ownership-acl-preflight.sql | shasum -a 256

# impact preview: aggregates only (applicants by outcome, not archived, by owner Office/Lohn, eligible now, later stage, no branch, legacy archived without row, ledgers)
git show <commit>:docs/manual-resolution/phase-a-prod-verification.sql | docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -P pager=off

# ownership and ACL preflight: every touched object, its owner and ACL; any BLOCKER row means "do not run as postgres, use the wrapper"
git show <commit>:docs/manual-resolution/ownership-acl-preflight.sql | docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -P pager=off
```
Preview sections: 2 storage mechanisms; 3 not archived, by owner, with the reason each excluded applicant is excluded (no branch, Lohn not completed, partial export, legacy `status = archived`, holding period); 4 eligible now and the resulting stage (`immediate_later_stage` is 0 by design); 5 overlap with the export rule; 6 legacy `status = archived` without an archive row (not repaired here); 7 applicants without a branch (reported, not archived, not changed); 8 already archived concluded applicants; 9 to 11 Belehrungen ledgers and counter.

### 2. Production ownership (important)
`postgres` is not a superuser in production and some public objects are owned by `supabase_admin` (the information-request functions and table; 11 objects at the PR #196 deployment). These migrations replace 8 functions, alter 3 tables and create 9 functions and 1 table; **none is supabase_admin-owned at the time of writing**, which the preflight proves per database (sections A, B, F). Do not assume it: a BLOCKER row in section A or B means the object must be changed through the ownership-preserving wrapper, never by transferring ownership.
Application (only with approval), in ONE transaction, as the superuser with a role switch so that new objects belong to `postgres`:
```sql
begin;
set local role postgres;
-- set local lifecycle.ack_outcome_archive = 'yes';   -- only after the preview was reviewed and approved (see 3.)
\i supabase/migrations/20261206095000_belehrung_transfer_error_resolution.sql
\i supabase/migrations/20261206100000_operational_outcome_lifecycle.sql
reset role;
-- pre-commit assertions: owners (postgres) and ACLs of the 9 new and 8 replaced functions, no browser/PUBLIC execute, supabase_admin-owned objects unchanged
commit;
```
Dry run: the same with `rollback` instead of `commit`. This was done on the isolated database with `applicant_information_requests` and the two information-request functions owned by `supabase_admin` (prod-like): all new objects `postgres`-owned, replaced functions still `postgres`-owned, foreign-owned objects untouched, no browser/PUBLIC execute.

### 3. Acknowledgment (guard)
The second migration refuses to apply while `auto_archive_enabled = 'true'` and applicants would be archived by the next run, unless `lifecycle.ack_outcome_archive = 'yes'` is set for the migration session. Record with the deploy:
*"I reviewed preview sections 3 and 4 dated <date>: N applicants (A office-owned, B Lohn-owned; outcomes: X Nicht angetreten, Y Manuell erledigt, Z pre-submission) will be archived by the next auto-archive run into Archiv; none moves to a later stage; nothing is deleted."*
No timer, no setting (`auto_archive_enabled`, `export_archive_days`, `office_inactivity_archive_days`, `retention_handoff_*`, `retention_deletion_enabled`, `lohn_archive_rule_effective_at`) changes.

## Rollback
`docs/manual-resolution/rollback.sql` (manual, one transaction, run BEFORE any rollback of PR #196): restores the previous function bodies, owners and ACLs, drops what these migrations created, restores the previous constraints. It refuses, changing nothing, when `auto_outcome` archive rows,
`manually_resolved` ledger rows or audit rows exist. Verified by `tests/integration/database/operational-outcome-rollback.test.ts` (migrate, roll back, re-apply: identical function bodies/owners/ACLs/constraints) and by the prod-like ownership dry run above. Archived rows are never deleted by the job.
