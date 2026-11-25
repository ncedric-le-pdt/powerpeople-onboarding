# Rollout: Office Aktualisierung, Erinnerungen, Belehrungen-Gruppierung, Lohn-Archiv

**Status: prepared, not deployed.** Nothing here has been applied to production. Every step that changes production
needs the owner's explicit approval; the owner runs every `sudo` step. Same procedure as
`docs/rollout-lohn-archiv-failure-detail/README.md` (migrations first with `psql -1` per file, application second).

Production runs `e16aa912bd80f393c0f5dd8916b2b012049549ec` at the time of writing.

## What changes

| Part | Database | Application |
|---|---|---|
| Erledigt for every open document | `20261128090000_office_erledigt_all_missing_documents.sql` (one function redefined, no table) | button shown for every "Fehlt" row |
| One label "Fehlt" | none | `Nachreichung offen` is displayed as `Fehlt`; the internal states `missing` / `waiting` are unchanged |
| New automatic reminder schedule | `20261128100000_automatic_reminder_schedule_v2.sql` (one column, one one-row table, two functions redefined) | reminder service, second email template |
| "Nicht erforderlich" confirmation | none | restyled confirmation |
| Belehrungen zvoove transfer grouped by employee | none | page + panel |
| Archive management moves to Lohn | `20261128110000_lohn_archive_management.sql` (three new functions) | Lohn actions/pages; Office archive route, actions and navigation removed |
| Manual archiving by export state | `20261128120000_manual_archive_permission_by_export_state.sql` (one helper, two functions redefined) | Office may archive applicants not exported to Lohn (button on the Office detail page); exported ones only Lohn |

No timer, unit file (comments only), environment variable, lifecycle switch or zvoove behaviour changes.
`auto_archive_enabled`, `lifecycle_routing_enabled`, `retention_handoff_enabled` and `retention_deletion_enabled` are not
touched and stay `false`.

## Automatic reminders: new schedule and the cut-over

| Step | Category in the database | Due | Content |
|---|---|---|---|
| Reminder 1 | `standard` | `applicants.submitted_at` + 1 day | one email listing every document that is still missing (Infektionsschutz included, requested by Office or not) |
| Reminder 2 | `infection_protection` | `sent_at` of the successful Reminder 1 + 5 days | one final email about the Infektionsschutz document only; not sent when it is complete, `Erledigt` or `Nicht erforderlich` |

Nothing follows Reminder 2. Idempotency is the existing partial unique index `(applicant_id, reminder_category)` for
non-failed automatic rows plus the claim-before-send state machine; a failed attempt frees the step for a retry on a
later run (retry window 14 days after the step became due), and the Resend idempotency key is stable per step and
applicant (`automatic-document-reminder:v2:<category>:<applicant>`). The scheduled job and its timer are unchanged.

**Historical applicants (decision proposed here, needs the owner's approval):**

* `automatic_reminder_schedule.v2_effective_from` is set to 5 days before the migration runs (owner decision: cover
  recent submitters). Only applicants whose `submitted_at` is at or after it enter the new schedule; they receive
  Reminder 1 on the next run once a day has passed since their submission. Everyone who submitted earlier gets **no**
  automatic reminder from the new schedule, so deploying cannot send a burst of old emails.
* Existing reminder rows keep `schedule_version = 1` and keep blocking their category, so nobody who received a reminder
  under the old schedule receives a second one in that category. An old-schedule `standard` reminder is not the anchor
  of Reminder 2.
* Applicants who have not submitted are no longer reminded automatically (the new clock is the submission).
* The window can be changed by hand (`update public.automatic_reminder_schedule set v2_effective_from = '<timestamp>'`).
  Preview who would receive Reminder 1 with `docs/rollout-office-aktualisierung/preview-reminders.sql` before and after.

## Preflight (read-only)

```bash
psql "$DATABASE_URL" -f docs/rollout-office-aktualisierung/preview-reminders.sql
```

## Rollout order

1. Backup as in the earlier runbooks; stop nothing.
2. Apply the three migrations in filename order, each with `psql -1 -v ON_ERROR_STOP=1 -f <file>`.
3. Deploy the application (`git pull`, `npm ci`, `npm run build`, owner restarts `powerpeople-onboarding.service`).
4. Verify (below). The reminder timer is neither enabled nor disabled by this rollout.

Compatibility: the currently deployed build keeps working against the new schema between steps 2 and 3, except that its
old reminder code would call the candidate function without the new optional argument (fine) and claim as before; the
database already applies the new schedule at that point, which is the intended cut-over moment. If that gap matters,
stop the reminder timer for the minutes between steps 2 and 3 (owner action).

## Verification after the rollout

```sql
select v2_effective_from from public.automatic_reminder_schedule;
select count(*) from public.internal_list_automatic_reminder_candidates('standard');          -- recent submitters (last 5 days, >1 day since submission) without an earlier reminder
select count(*) from public.internal_list_automatic_reminder_candidates('infection_protection'); -- 0 until a reminder was sent 5+ days ago
select proname from pg_proc where proname in ('lohn_archive_applicant','lohn_restore_applicant','lohn_resolve_retention_review');
select key, value from public.applicant_lifecycle_settings where key in
  ('auto_archive_enabled','lifecycle_routing_enabled','retention_handoff_enabled','retention_deletion_enabled'); -- all false
```

In the application: `/office/archive` answers 404 for Office; a Lohn user opens `/lohn/archive`, restores a test
applicant and archives one; Office sees `Fehlt` rows with `Erledigt` in `/office/updates`.

## Rollback

Application: redeploy the previous commit. Database (each script is one transaction, safe to run on its own):

* `rollback-lohn-archive-management.sql` – drops the three Lohn functions (history rows they wrote stay).
* `rollback-reminder-schedule.sql` – old 48 h / 7 day functions again; read its header first (schedule-v2 rows keep
  blocking their category; stop the reminder timer while running it).
* `rollback-manual-archive-permission.sql` – both roles may archive any applicant of their branch again.
* `rollback-erledigt.sql` – Erledigt only for requested Nachreichungen again (recorded completions stay).

## Risks

* Applicants who were relying on the old in-progress reminders (48 h after first activity) get none any more; by
  requirement the first reminder is tied to the submission.
* `office_restore_applicant` and `office_resolve_retention_review` still exist (service role only) but nothing in the application
  calls them any more; they are the candidates of the post-rollout cleanup. `office_archive_applicant` is in use again
  (Office manual archive of not-exported applicants).
* Manual archiving is split by export state (owner decision): Office archives applicants not exported to Lohn, only Lohn
  archives exported ones. Office cannot see or restore archived applicants (Archiv belongs to Lohn).
* `docs/rollout-office-aktualisierung/office-archive-functions-audit.md` lists which `office_*` archive functions are
  needed and proposes the post-rollout cleanup (nothing revoked now).
