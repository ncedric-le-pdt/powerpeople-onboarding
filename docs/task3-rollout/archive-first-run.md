# First production archive run: who qualifies, and how to start safely

The job archives an applicant when their **latest successful direct zvoove export** (`success` or
`already_current`, `resolved_at`) is at least 10 calendar days old (Europe/Berlin date). Archiving only hides the
applicant from the active Office views; nothing is deleted and Wiederherstellen reverses it. The job ships
**disabled** (`auto_archive_enabled = 'false'`) and the timer is not installed by the deployment.

## 1. The 59 applicants (read-only analysis, 2026-11-19)

Production has 67 applicants with a successful direct export. Three applicants have an **unresolved
`partial_success`** (see below) and are excluded by the rule, so 65 remain, of which **59 are due today** and 6 are
not yet due (< 10 days). The queries are in `archive-due-analysis.sql` (counts only, no personal data); re-run it
before the first run. (On 2026-11-18, before the `partial_success` rule, the figure was 61.)

| Category | Count (of the 59) |
|---|---|
| Age since latest success: 10-14 days / 15-30 / 31-45 / over 45 | 3 / 10 / 40 / 6 |
| `applicants.status = submitted`, workflow `exported` | 59 / 59 |
| Branch Mannheim | 59 |
| Imported from zvoove (candidate link) | 59 |
| Latest success is `success` / `already_current` | 56 / 3 |
| With a successful XLSX export record as well | 2 (irrelevant for the rule) |
| With onboarding suppression, open Nachreichung, or later pending / uncertain / partial attempt | 0 / 0 / 0 |
| Lohn review completed / not yet completed | 55 / 4 |
| With a submission receipt | 23 |

How they became eligible: every one has a confirmed direct zvoove export older than 10 days; none is in progress
or marked. The population is dominated by older exports (46 are older than 14 days and 40 are 31-45 days old)
because the feature is new, so the **first enabled run would archive all 59 at once** (batch limit is 100).

### Unexpected cases

1. **Three applicants with an unresolved `partial_success` are excluded** (fifth migration, section 0 of the README):
   two have a completed export (one whose latest attempt is a `partial_success`; one whose later `documents_only`
   success did not provably settle its outstanding documents) and one has only a `partial_success` (the workflow is
   `exported`, but it is not counted as a completed export; "Manuell erledigt" is not offered). They stay in the
   active views until Office reconciles the documents or a later export succeeds.
2. **Two applicants have later `failed` attempts (`zvoove_read_failed`)** after their latest success. A failed
   attempt is not an unresolved export, so the rule archives them; this looks harmless (a later read failed) but
   is worth a glance by Office.
3. **Four of the 59 have no completed Lohn review.** Lohn views are not changed by TASK3, so Lohn keeps seeing and
   completing them; only the Office lists change.
4. Nothing else was found that would block: no pending or uncertain attempts, no suppressed applicants, no
   never-submitted applicants, no applicants that are exported but not `submitted`.

## 2. Evaluate-only procedure (first run; nothing is archived)

Prerequisites: migrations applied, `auto_archive_enabled = 'false'` (the default), timer not installed.

```bash
# on the server; both statements are safe with the setting at 'false'
docker exec -i supabase-db psql -U postgres -At -F ' | ' -v ON_ERROR_STOP=1 < docs/task3-rollout/archive-due-analysis.sql
docker exec supabase-db psql -U postgres -At -F ' | ' -c "select mode, evaluated, archived, skipped_in_flight, skipped_other, failed from internal_run_applicant_auto_archive(100);"
docker exec supabase-db psql -U postgres -At -c "select count(*) from applicant_archives;"
```

The run's only write is one counts-only row in `applicant_lifecycle_job_runs`. **Go** (the numbers may be reviewed
with Office) when: `mode = evaluate`, `archived = 0`, `failed = 0`, `evaluated` equals the "due" count from the
analysis, and `applicant_archives` is still empty. **Stop** on any other value, especially `mode = archive` (the
setting is on: set it to `'false'` first) or `failed > 0`.

## 3. Staged enabling (separate approval, after the evaluate review)

Because enabling at the default would archive all 59 immediately, raise the age threshold first and lower it in
steps, reviewing the Archiv page in between (Wiederherstellen is available throughout):

| Step | `export_archive_days` | Would archive (2026-11-19 data) |
|---|---|---|
| 1 | 45 | 6 |
| 2 | 30 | 46 (cumulative) |
| 3 | 14 | 57 |
| 4 | 10 (default) | 59 |

Numbers come from `archive-due-analysis.sql` ("would archive at other thresholds": 10 -> 59, 14 -> 57, 21 -> 46,
30 -> 46, 45 -> 6, 55 -> 1). No applicant is 21-29 days old, so steps at 30 and 21 are identical; the data moves by
one day each day, so recompute immediately before enabling.

```sql
update public.applicant_lifecycle_settings set value = '45', updated_at = now() where key = 'export_archive_days';
update public.applicant_lifecycle_settings set value = 'true', updated_at = now() where key = 'auto_archive_enabled';
-- run once by hand (or let the timer run), review the Archiv page, then lower the value for the next step
```

Install the timer only after step 1 has been reviewed (`deploy/systemd/README-applicant-archive.md`); each daily
run archives at most 100 applicants. To stop at any point: set `auto_archive_enabled` back to `'false'` (and
disable the timer), see rollback tree B.
