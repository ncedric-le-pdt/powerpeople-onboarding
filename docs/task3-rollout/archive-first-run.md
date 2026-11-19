# First production archive run: who qualifies, and how to start safely

The job archives an applicant when their **latest successful direct zvoove export** (`success` or
`already_current`, `resolved_at`) is at least 10 calendar days old (Europe/Berlin date). Archiving only hides the
applicant from the active Office views; nothing is deleted and Wiederherstellen reverses it. The job ships
**disabled** (`auto_archive_enabled = 'false'`) and the timer is not installed by the deployment.

## 1. The 61 applicants (read-only analysis, 2026-11-18)

Production had 97 applicants: 67 with a successful direct export, **61 due today**, 6 not yet due (< 10 days).
The queries are in `archive-due-analysis.sql` (counts only, no personal data); re-run it before the first run.

| Category | Count (of the 61) |
|---|---|
| Age since latest success: 10-14 days / 15-30 / 31-45 / over 45 | 3 / 11 / 41 / 6 |
| `applicants.status = submitted`, workflow `exported` | 61 / 61 |
| Branch Mannheim | 61 |
| Imported from zvoove (candidate link) | 61 |
| Latest success is `success` / `already_current` | 58 / 3 |
| With a successful XLSX export record as well | 2 (irrelevant for the rule) |
| With onboarding suppression, open Nachreichung, or open exports | 0 / 0 / 0 |
| Lohn review completed / not yet completed | 57 / 4 |
| With a submission receipt | 25 |

How they became eligible: every one has a confirmed direct zvoove export older than 10 days; none is in progress
or marked. The population is dominated by older exports (47 are older than 30 days) because the feature is new, so
the **first enabled run would archive all 61 at once** (batch limit is 100).

### Unexpected cases

1. **One applicant's latest attempt is `partial_success`** (after an earlier success). Under the current rule it
   would be archived although a document export needs reconciliation. See README section 0: decide before enabling.
2. **Two applicants have later `failed` attempts (`zvoove_read_failed`)** after their latest success. A failed
   attempt is not an unresolved export, so the rule archives them; this looks harmless (a later read failed) but
   is worth a glance by Office.
3. **One further applicant outside the 61** is `exported` in the workflow with only a `partial_success` and no
   success: not in "Zuletzt exportiert", never auto-archived, and "Manuell erledigt" would be offered (section 0).
4. **Four of the 61 have no completed Lohn review.** Lohn views are not changed by TASK3, so Lohn keeps seeing and
   completing them; only the Office lists change.
5. Nothing was found that would block: no pending or uncertain attempts, no suppressed applicants, no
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

Because enabling at the default would archive all 61 immediately, raise the age threshold first and lower it in
steps, reviewing the Archiv page in between (Wiederherstellen is available throughout):

| Step | `export_archive_days` | Would archive (2026-11-18 data) |
|---|---|---|
| 1 | 45 | 6 |
| 2 | 30 | 48 (cumulative) |
| 3 | 14 | 59 |
| 4 | 10 (default) | 61 |

```sql
update public.applicant_lifecycle_settings set value = '45', updated_at = now() where key = 'export_archive_days';
update public.applicant_lifecycle_settings set value = 'true', updated_at = now() where key = 'auto_archive_enabled';
-- run once by hand (or let the timer run), review the Archiv page, then lower the value for the next step
```

Install the timer only after step 1 has been reviewed (`deploy/systemd/README-applicant-archive.md`); each daily
run archives at most 100 applicants. To stop at any point: set `auto_archive_enabled` back to `'false'` (and
disable the timer), see rollback tree B.
