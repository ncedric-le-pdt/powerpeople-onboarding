# TASK3 rollout: operational outcomes, latest exports, Archiv, automatic archive

Production has no Supabase migration ledger: migrations are applied by hand (`psql -1 -f <file>` inside
the `supabase-db` container). Nothing here is automatic.

## Verified production state (read-only, 2026-11-18)

* No `supabase_migrations` schema exists. `20261107100000` (operational outcomes) was **not** applied:
  its tables and functions are absent and `office_list_applicants` still has the 9-argument signature.
* An md5 comparison of every `public` function body, every `public` table's column signature and every
  trigger against the repository state *without* TASK3 matched exactly for everything outside Belehrungen.
  So the function bodies the TASK3 migrations replace are the ones the migrations were generated from.
* The Belehrungen differences are the undeployed BEL migrations (not TASK3's concern).

## Production preflight (read-only, run first, stops on any difference)

```bash
psql -v ON_ERROR_STOP=1 -f docs/task3-rollout/preflight.sql
```

It is one read-only `DO` block (no writes, no temporary objects). It compares the live `public` schema with the
expected baseline embedded in the script (an md5 of every function body, every table's column signature and the
trigger names; 276 objects; Belehrungen objects are excluded because that module is deployed separately) and
**raises an exception, stopping the run, if** any TASK3 object already exists, a baseline object is missing or
differs, or an unknown object exists (only the Supabase helper `rls_auto_enable()` is allowed). It prints
`PREFLIGHT OK` otherwise. **Do not apply any migration unless it prints `PREFLIGHT OK`.**

Verified on 2026-11-18: it passes on a scratch database at the baseline and on production (read-only), and it
fails on a scratch database with a changed function body, with an extra table, and after TASK3 was applied.

The baseline belongs to the repository state before TASK3 (main with the BEL migrations that are in main at
that time). If main gains other non-Belehrungen migrations before the rollout, regenerate the baseline (build a
scratch database from main without the TASK3 files, run the `actual` query, which is the one embedded in
`preflight.sql`, and replace the `values` list). `docs/task3-rollout/inventory.sql` is the plain read-only
listing (object name and md5) for manual diffing.

## Order (after the BEL migrations that are being deployed)

1. `20261120090000_applicant_operational_outcomes.sql`  (PR1 content, now in main as renamed in #144)
2. `20261120100000_dashboard_latest_exports.sql`        (#144)
3. `20261120110000_applicant_archive_restore.sql`       (#145)
4. `20261120120000_applicant_auto_archive.sql`          (#146; job OFF by default)

Apply each with `psql -1 -v ON_ERROR_STOP=1 -f`, in this order, before deploying the application build that
contains the matching PR (the list service passes `p_operational_view`; the archive pages call the archive
RPCs). Deploy the application only after all four files are applied.

## Before

* Merge order #144, #145, #146 with all three checks green at each PR's latest HEAD.
* Take a database backup / snapshot and note its identifier.
* Do not install the archive timer, and do not set `APPLICANT_ARCHIVE_CRON_SECRET` yet.

## Smoke tests (read-only unless stated)

1. `select to_regclass('public.applicant_operational_outcomes'), to_regclass('public.applicant_archives'), to_regclass('public.applicant_lifecycle_settings');` all non-null.
2. `select value from applicant_lifecycle_settings where key = 'auto_archive_enabled';` returns `false`.
3. Office dashboard loads; "Zuletzt exportiert" shows at most six entries, newest first.
4. Bewerber:innen list loads, search works; "Verlauf" shows nobody yet; Archiv page loads empty.
5. An existing applicant detail page loads; the "Nicht angetreten" (post-submission) button appears only for a submitted applicant; do **not** click it on real data without approval.
6. Evaluate-only job run (writes one counts-only row, archives nothing): `select * from internal_run_applicant_auto_archive();` must report `mode = evaluate`, `archived = 0`; review `evaluated` against expectations before ever enabling.
7. Existing flows: an XLSX export and a document reminder preview still work for a normal applicant.

## Enabling the automatic archive (separate approval)

Only after reviewing several evaluate runs: install the unit and timer per
`deploy/systemd/README-applicant-archive.md`, then
`update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled';`.

## Rollback

**Manual only. It was tested on a scratch database, never on production.** The script is
`docs/task3-rollout/rollback-task3.sql`; it cannot run by accident:

* it lives in `docs/`, not in `supabase/migrations`, so no migration runner, seed or CI job picks it up;
* it uses `psql` meta-commands, so any other executor fails to parse it instead of running it;
* it does nothing unless called with `-v confirm_task3_rollback=1`;
* it refuses to run while `auto_archive_enabled` is `true`;
* it never drops a TASK3 table and never deletes or updates a row.

```bash
psql -1 -v ON_ERROR_STOP=1 -v confirm_task3_rollback=1 -f docs/task3-rollout/rollback-task3.sql
```

Tested on a scratch database: with outcomes, archives, restores and a job run in place, the six TASK3 tables
(`applicant_operational_outcomes`, `applicant_operational_events`, `applicant_archives`,
`applicant_archive_events`, `applicant_lifecycle_settings`, `applicant_lifecycle_job_runs`) were identical
before and after the rollback, the TASK3 functions and export guards were gone, and without the confirmation
variable or with the job enabled nothing changed. This test mutates the database's functions, so it is a
manual check and is not part of CI.

* Application: redeploy the previous build (the old build ignores the new tables).
* Database functions and guards: `psql -1 -v ON_ERROR_STOP=1 -f docs/task3-rollout/rollback-task3.sql`.
  It restores the pre-TASK3 function bodies exactly (verified: after applying all four migrations and then
  this script on a scratch database, every pre-existing function and trigger is byte-identical to the
  baseline) and removes the TASK3 functions and export guards. The timer must be stopped and
  `auto_archive_enabled` set to `false` first.
* The TASK3 tables are kept on purpose (they hold outcome decisions and archive history). Archived
  applicants become visible again in the old lists only after `delete from applicant_archives;`, which is a
  business decision, not part of the script. Dropping the tables needs separate approval.
* Data written while TASK3 was live (outcomes, archives) is not touched by the rollback.
