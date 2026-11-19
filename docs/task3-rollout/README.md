# TASK3 production rollout runbook

Operational outcomes, "Zuletzt exportiert", Archiv/Wiederherstellen and the automatic archive are on `main`
(PRs #137, #144, #145, #146). **Nothing of TASK3 is applied to production.** This runbook is preparation
only; every step that changes production needs the approval listed in "Approvals".

Production has no Supabase migration ledger: migrations are applied by hand with `psql` inside the
`supabase-db` container, in filename order. Do not assume a historical migration is missing; decide from the
schema (see `preflight.sql`).

Files in this directory:

| File | Purpose |
|---|---|
| `preflight.sql` | read-only; compares the live schema with the expected baseline, stops on any difference |
| `inventory.sql`, `backup-verify.sql` | read-only fingerprints (object md5s; row counts) |
| `archive-due-analysis.sql` | read-only, counts only: who would be archived and why |
| `rollback-task3.sql` | manual, confirmation-gated database-function rollback |
| `backup-and-restore-check.md` | backup, and how to prove it is usable without touching production |
| `compatibility-rehearsal.md` | the deployed app against the new schema, rehearsed in isolation |
| `archive-first-run.md` | the 61 applicants, evaluate-only procedure, staged enabling |

## 0. Open decision to settle before the archive job is ever enabled

`applicant_zvoove_export_attempts.status` also has `partial_success` (structured export done, at least one
document failed or needs reconciliation). The application counts a full-scope `partial_success` as an export
(workflow becomes `exported`), but TASK3 counts only `success` / `already_current` as a successful export and
does not treat `partial_success` as unresolved. In production this affects two applicants (found read-only):

* one applicant is `exported` in the workflow with **only** `partial_success`: not in "Zuletzt exportiert", never
  auto-archived, and "Manuell erledigt" would be offered;
* one of the 61 due applicants has a `partial_success` **after** its latest success and would be archived.

Recommended (conservative, in line with "treat unresolved or ambiguous exports as blockers"): treat a
`partial_success` without a later `success` / `already_current` as an unresolved export for the archive and for
"Manuell erledigt", exactly like `verification_failed`. That is a small additive migration, not part of this
runbook; it needs your decision and must land before `auto_archive_enabled` is switched on. It does not block
applying the four migrations or deploying the application.

## 1. Checklist with stop/go criteria

Run in order. **STOP** means: do not continue and do not "fix forward"; decide at the rollback tree (section 6).

| # | Step | Go when | Stop when |
|---|---|---|---|
| G0 | Approvals in section 7 are in hand; a maintenance window is agreed (writes are quiet: no export or reminder running) | all approvals recorded | any missing |
| G1 | Record the **rollback target**: deployed commit and service state (`git -C <app dir> rev-parse HEAD`, `systemctl is-active powerpeople-onboarding`) | commit recorded (it was `284211c` on 2026-11-18) | cannot be read |
| G2 | `main` is green: the CI run on the commit to be deployed has Quality, Integration and E2E success | all three success on that exact commit | any failed or pending |
| G3 | Pre-build the new app on the server without restarting (`npm ci && npm run build`), so the restart is seconds | build succeeds | build fails |
| G4 | **Backup** per `backup-and-restore-check.md` and **verify it** (checksum, TOC, throw-away restore, fingerprint diff) | fingerprint identical, checksum OK | any difference or restore error |
| G5 | **Preflight**: `docker exec -i supabase-db psql -U postgres -v ON_ERROR_STOP=1 < preflight.sql` | prints `PREFLIGHT OK` | any `PREFLIGHT FAILED` line |
| G6 | No export is running: `select count(*) from applicant_zvoove_export_attempts where status in ('pending','verification_failed');` | 0 (it was 0 on 2026-11-18) | > 0: wait or reconcile first |
| G7 | Apply the four migrations one by one (section 3). Each file is atomic (`-1`) | each prints no error | any error: STOP; earlier files stay applied (see tree) |
| G8 | Re-run `inventory.sql` / spot checks: TASK3 tables exist, `auto_archive_enabled = 'false'` | as stated | otherwise |
| G9 | Restart the pre-built application (`systemctl restart powerpeople-onboarding`) | service active, Office dashboard loads | any 5xx, or failing smoke test |
| G10 | Smoke tests (section 5) | all pass | any failure |
| G11 | Evaluate-only archive run (`archive-first-run.md`); review; **do not enable** | `mode = evaluate`, `archived = 0` | `archived > 0` or an error |

Commands run from the repository checkout on the server; the `psql` commands read the file from the host:
`docker exec -i supabase-db psql -U postgres -v ON_ERROR_STOP=1 -1 < <file>`.

## 2. Verified production state (read-only, 2026-11-18)

* No `supabase_migrations` schema. None of the TASK3 tables or functions exist; `office_list_applicants` has the
  old 9-argument signature.
* Outside Belehrungen, every `public` function body, table signature and trigger is identical to the repository
  state without TASK3 (`preflight.sql` encodes this: 276 objects).
* Deployed application: commit `284211c` (merge of #135), clean working tree, service active.
* Production Belehrungen schema is applied through `20261104090000`; `20261118090000` and later are not.
* No pending or uncertain export attempts.

## 3. Migration order (and Belehrungen)

TASK3, in this order, after any Belehrungen files that are being deployed:

1. `20261120090000_applicant_operational_outcomes.sql`
2. `20261120100000_dashboard_latest_exports.sql`
3. `20261120110000_applicant_archive_restore.sql`
4. `20261120120000_applicant_auto_archive.sql` (job OFF by default)

Pending Belehrungen migrations (all sort before TASK3): `20261118090000`, `20261119090000`, `20261119100000`
(#141), `20261119200000`, `20261119210000`, `20261119220000` (#147), `20261119300000` (#142),
`20261119400000` (#143). None is applied in production yet.

Evidence that TASK3 and Belehrungen are independent: no TASK3 migration mentions Belehrungen; no pending
Belehrungen migration touches a shared object; a scratch database built with TASK3 applied **before** all the
pending Belehrungen files and one built in plain filename order (Belehrungen first) end up with an identical
schema (856 objects: function bodies, function privileges, table signatures, triggers, indexes). So the order
between the two modules is a free choice; filename order (Belehrungen first, then TASK3) is the default, and
the TASK3 preflight stays valid whichever Belehrungen subset is applied because it excludes Belehrungen objects.
Re-generate the preflight baseline if `main` gains other non-Belehrungen migrations (see `preflight.sql`).

## 4. Application deployment

`git fetch`, check out the verified commit, `npm ci`, `npm run build` (G3, before the window), then only
`systemctl restart powerpeople-onboarding` inside the window. Migrations first, application second: the
currently deployed app keeps working against the new schema (`compatibility-rehearsal.md`), so there is no
broken interval between G7 and G9. Do **not** install the archive timer or set `APPLICANT_ARCHIVE_CRON_SECRET`
as part of this deployment.

## 5. Smoke tests

Read-only unless marked. After G9:

1. `select to_regclass('public.applicant_operational_outcomes'), to_regclass('public.applicant_archives'), to_regclass('public.applicant_lifecycle_settings');` all non-null.
2. `select value from applicant_lifecycle_settings where key = 'auto_archive_enabled';` is `false`.
3. Office dashboard loads; "Zuletzt exportiert" shows at most six entries, newest first.
4. Bewerber:innen list loads and searches; "Verlauf" is empty; Archiv loads empty.
5. An existing applicant's detail page loads. The post-submission "Nicht angetreten" and "Manuell erledigt" buttons appear only when eligible. **Do not click them on real data** without approval.
6. Aktualisierung (updates) queue loads; communication history loads.
7. Lohn portal list and one applicant review page load (Lohn is unchanged by TASK3).
8. An XLSX export download works for an export-ready applicant (writes an export record: use a test applicant or skip with approval).
9. `systemctl list-timers` shows only the existing timers; no archive timer.

## 6. Rollback decision tree

Three independent layers; take the smallest one that fixes the problem.

```
Problem after G7..G11?
|
+-- Application misbehaves (UI error, 5xx), database fine
|     -> A. APPLICATION ROLLBACK: check out the commit recorded at G1, `npm ci && npm run build`,
|        `systemctl restart powerpeople-onboarding`. The old build works against the new schema
|        (rehearsed), nothing in the database changes. TASK3 data stays.
|
+-- Anything touching the archive job (unexpected archive, wrong evaluate numbers, timer installed)
|     -> B. DISABLE THE JOB, in this order:
|        1. `update public.applicant_lifecycle_settings set value = 'false' where key = 'auto_archive_enabled';`
|        2. `systemctl disable --now powerpeople-applicant-archive.timer` (only if it was installed)
|        3. Wrongly archived applicants: Office uses Wiederherstellen (restores state only; no export, no
|           message). A restored applicant is not re-archived for 10 calendar days.
|        No database function rollback is needed; the job writes nothing but archive rows and run counts.
|
+-- A TASK3 database function or guard misbehaves (list, dashboard, export guard, reminder guards)
|     -> C. DATABASE-FUNCTION ROLLBACK, only after B (the script refuses while the job is enabled):
|        `docker exec -i supabase-db psql -U postgres -v ON_ERROR_STOP=1 -1 -v confirm_task3_rollback=1 < rollback-task3.sql`
|        Restores the pre-TASK3 function bodies, removes the TASK3 functions and export guards; keeps every
|        TASK3 table and row. Then do A if the new build calls the removed functions.
|
+-- A migration file failed half-way through the four (G7)
|     -> each file is atomic. Files already applied stay. STOP, report the exact error. If 1-2 are applied the
|        old and new application both work; do not edit and re-run blindly. Roll back with C only if the
|        applied files cause a problem.
|
+-- Data damaged / unexplained row changes (not expected: TASK3 never rewrites existing rows)
      -> D. RESTORE: only with explicit approval, from the verified backup, into a temporary database first;
         never restore over the live database without a decision.
```

Rollback of the database is deliberately functions-only: TASK3 tables hold decisions and audit history (outcomes,
archive/restore events). Dropping them is a separate, explicitly approved step. `rollback-task3.sql` is manual,
psql-only, confirmation-gated and was tested on a scratch database only, never on production: it keeps all six
TASK3 tables identical, and without the confirmation variable or while the job is enabled it does nothing.

## 7. Approvals required (none given yet)

1. Production backup, maintenance window and the order of Belehrungen vs TASK3.
2. Applying the four migrations by hand (after G4, G5 pass).
3. Deploying the application commit.
4. Installing the archive timer and setting its secret (separate from 2 and 3).
5. Switching `auto_archive_enabled` on, after the evaluate-only review and the decision in section 0.
6. Open business decisions: "Zuletzt exportiert" counts only direct zvoove exports; a restored applicant is not
   re-archived for 10 days; applicants with an outcome but no export have no automatic archive interval;
   how to treat `partial_success` (section 0).

## 8. Gaps in the previous runbook (fixed here)

No backup or restore-check procedure; no per-step stop/go; no statement about the deployed app's compatibility;
Belehrungen ordering described only as "after the BEL migrations that are being deployed"; no explanation or
staging for the first archive run; no rollback decision tree or timer-disable step; no record of the rollback
target; the `psql` commands did not say how to feed host files to the container; no Lohn smoke test; and the
`partial_success` mismatch (section 0) was unknown.

## 9. Reference: the preflight

`preflight.sql` is one read-only `DO` block (no writes, no temporary objects). It compares the live `public` schema
with the expected baseline embedded in the script (an md5 of every function body, every table's column signature
and the trigger names; 276 objects; Belehrungen objects excluded because that module is deployed separately) and
raises an exception, stopping the run, if any TASK3 object already exists, a baseline object is missing or
differs, or an unknown object exists (only the Supabase helper `rls_auto_enable()` is allowed). It prints
`PREFLIGHT OK` otherwise. Do not apply any migration unless it prints `PREFLIGHT OK`.

Verified: it passes on a scratch database at the baseline, on a scratch database with all pending Belehrungen
migrations, and on production (read-only); it fails on a changed function body, an extra table, and after TASK3
was applied.

To regenerate the baseline (if `main` gains other non-Belehrungen migrations): build a scratch database from `main`
without the TASK3 files, run the `actual` query embedded in `preflight.sql`, and replace the `values` list.
`inventory.sql` is the plain read-only listing (object name and md5) for manual diffing.

## 10. Reference: the rollback script

`rollback-task3.sql` is manual only and was tested on a scratch database, never on production. It cannot run by
accident: it lives in `docs/`, not in `supabase/migrations`; it uses `psql` meta-commands, so any other executor
fails to parse it; it does nothing unless called with `-v confirm_task3_rollback=1`; it refuses to run while
`auto_archive_enabled` is `true`; it never drops a TASK3 table and never deletes or updates a row. Tested: with
outcomes, archives, restores and a job run in place, the six TASK3 tables (`applicant_operational_outcomes`,
`applicant_operational_events`, `applicant_archives`, `applicant_archive_events`, `applicant_lifecycle_settings`,
`applicant_lifecycle_job_runs`) were identical before and after, the TASK3 functions and export guards were gone,
and every pre-existing function and trigger was byte-identical to the baseline. The test changes the database's
functions, so it is a manual check and not part of CI. Archived applicants become visible in the old lists only
after `delete from applicant_archives;`, which is a business decision and not part of the script.
