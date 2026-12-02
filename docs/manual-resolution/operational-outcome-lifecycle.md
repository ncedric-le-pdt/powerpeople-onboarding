# "Nicht angetreten" / "Manuell erledigt": lifecycle, visibility, search

Migration `20261205130000_operational_outcome_lifecycle.sql` (applies on top of `20261205120000`). No data is changed by applying it.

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
   in the search suggestions (which show the outcome).
3. `office_inactivity_archive_days` (5) after the clock, the existing job `internal_run_applicant_auto_archive` archives through the
   audited `internal_archive_applicant`, source `auto_outcome`. Clock = the decision, or later applicant-originated activity / explicit restore.
   Safeguards re-checked under the applicant lock: still concluded, not archived, no unresolved partial export, no export in flight.
4. Archived applicants leave every Bewerber/dashboard list; no outcome filter returns an archived applicant.
5. Archiv / Aufbewahrung / Löschprüfung (Lohn area; Archiv belongs to Lohn) show the effective outcome (both representations) and filter by it.
6. The outcome row is never changed by archiving. Then the unchanged retention flow applies (35 days from the clock: Aufbewahrung or Löschprüfung;
   deletion stays disabled: `retention_deletion_enabled` is untouched).

The export-based rule function is **not redefined**. The job just leaves concluded applicants to the outcome rule, so their holding period starts at the decision
and not at an older export. Applicants without an outcome are processed exactly as before.

## Stage semantics (no accidental skipping)
`inactive_since` of an `auto_outcome` row is the clock (decision), so Archiv lasts until clock + 35 days. An applicant decided long ago is credited
its historical inactivity exactly like every archived applicant under lifecycle v2: it can be archived and immediately belong to Aufbewahrung /
Löschprüfung (preview section 4 counts them). A recent decision can never start later than the decision.

## Reactivation
Applicant-originated activity after the decision restarts the clock (not archived at the old boundary); a submission removes a pre-submission mark;
an explicit Lohn restore restarts it (re-archived 5 days later, same as normal applicants). Office-side work never reactivates (lifecycle v2).

## Authorization / ownership
No new API-facing function. The five new functions are internal (no role may execute them). `office_list_applicants`, `office_list_archived_applicants` and
`internal_archive_scope` keep their signatures and grants. Office/Lohn archive ownership is unchanged (manual Office archive of an exported applicant is still refused).
Invitation and reminder suppression read the same tables as before.

## Rollout (production, existing active jobs: nothing has to be stopped)
1. Run `phase-a-prod-verification.sql` (read-only, aggregates only) before deploying. Sections 3 and 4 give: affected applicants, currently non-archived,
   eligible now under the 5-day rule, and how many would immediately belong to a later stage; section 6 the legacy `status = archived` rows without an archive row (not repaired here).
2. The migration guard refuses to apply while `auto_archive_enabled = 'true'` and applicants would be archived by the next run, unless acknowledged:
   `set lifecycle.ack_outcome_archive = 'yes'` in the migration session. Acknowledgment text to record with the deploy:
   *"I reviewed preview sections 3 and 4 dated <date>: N applicants (A Nicht angetreten, B Manuell erledigt, C pre-submission) will be archived by the next auto-archive run, M of them directly into Aufbewahrung/Löschprüfung; nothing is deleted."*
3. No timer, no setting (`auto_archive_enabled`, `export_archive_days`, `office_inactivity_archive_days`, `retention_handoff_*`, `retention_deletion_enabled`) changes.

## Rollback
Functions can be restored from `20261125090000` (`internal_archive_applicant`, `internal_run_applicant_auto_archive`, `internal_archive_scope`, `office_list_archived_applicants`) and `20261120110000`
(`office_list_applicants`); `applicant_archives_source_check` restored to `('auto_export','manual')` after `auto_outcome` rows are re-sourced or removed by hand. Archived rows are never deleted by the job.
