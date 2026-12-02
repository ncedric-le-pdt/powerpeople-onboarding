# "Nicht angetreten" / "Manuell erledigt": lifecycle, visibility, search

Migration `20261206100000_operational_outcome_lifecycle.sql` (applies after PR #196's `20261206090000` and this work's `20261205120000`). No data is changed by applying it.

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
Order: PR #196 (its migration) -> read-only preview (below) -> `20261205120000` -> `20261206100000`.
1. Run `phase-a-prod-verification.sql` (read-only, aggregates only). Sections 2 to 4: affected applicants by storage mechanism, not archived, by owner (Office/Lohn), eligible now,
   excluded (no branch, Lohn not completed, partial export, legacy `status = archived`), later stage (0 by construction). Section 6: legacy `status = archived` rows without an archive row (not repaired here).
   Section 7: applicants without a branch (pre-submission marks among them are reported, not archived, not changed).
2. The migration guard refuses to apply while `auto_archive_enabled = 'true'` and applicants would be archived by the next run, unless acknowledged:
   `set lifecycle.ack_outcome_archive = 'yes'` in the migration session. Acknowledgment text to record with the deploy:
   *"I reviewed preview sections 3 and 4 dated <date>: N applicants (A office-owned, B Lohn-owned; outcomes: X Nicht angetreten, Y Manuell erledigt, Z pre-submission) will be archived by the next auto-archive run into Archiv; none moves to a later stage; nothing is deleted."*
3. No timer, no setting (`auto_archive_enabled`, `export_archive_days`, `office_inactivity_archive_days`, `retention_handoff_*`, `retention_deletion_enabled`) changes.

## Rollback
Functions can be restored from `20261125090000` (`internal_archive_applicant`, `internal_run_applicant_auto_archive`, `internal_archive_scope`, `office_list_archived_applicants`) and `20261120110000`
(`office_list_applicants`); `applicant_archives_source_check` restored to `('auto_export','manual')` after `auto_outcome` rows are re-sourced or removed by hand. Archived rows are never deleted by the job.
