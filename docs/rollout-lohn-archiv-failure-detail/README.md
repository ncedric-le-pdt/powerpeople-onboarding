# Rollout: Lohn Archiv + zvoove document-transfer fix (failure_detail)

> Rollout completed on 24 November 2026. Production commit: e686df9a79c62dcf06170c75699a1e8553a22e54. Both migrations applied and verified, application health confirmed, and existing timers unchanged. This runbook is retained for operational reference and rollback procedures.

**Status: completed — production rollout performed on 24 November 2026.** Every step that changes production needs the owner's explicit approval; the
owner runs every `sudo` step. This checklist follows the established procedure of `docs/task3-rollout/README.md`
(G-steps, `psql -1` per migration file, migrations first and application second). Where it differs, it says so.

## What goes to production

Deployed now: `908153180449ff120a1075d6d764610ab08fd0d5` (Lifecycle V2, PR #177). To deploy: the verified `main`
commit (`e686df9a79c62dcf06170c75699a1e8553a22e54` at the time of writing; use the newest verified one). Changes in
between, with no package, config, environment variable or timer change:

| Part | Content |
|---|---|
| Lohn Archiv (#178) | migration `20261126090000_lohn_archive_views.sql` (four functions, no table, no data) + read-only Lohn pages |
| Document transfer fix (#179, #180) | migration `20261126100000_zvoove_document_export_failure_detail.sql` (one nullable column, two check constraints, the record RPC gets an optional 17th argument) + list/guard/persistence code |
| Docs | deletion design notes (no effect) |

Production preflight (2026-11-24, read-only): no migration ledger, the four Lohn functions absent, Lifecycle V2
present, `failure_detail` absent, one 16-argument `zvoove_export_record_document_result`. So both migrations are
needed, in filename order.

Not part of this rollout and not touched: timers and units, environment variables, lifecycle and retention switches
(`auto_archive_enabled`, `lifecycle_routing_enabled`, `retention_handoff_enabled`, `retention_deletion_enabled` stay
`false`), deletion, any zvoove write, Milli's documents (separate approval, section 3).

## Compatibility facts (rehearsed on scratch databases, never on production)

* The currently deployed build works against the new schema: the record RPC's new argument has a default, and the old
  build never sends it. Between the migrations and the restart nothing is broken.
* The new build sends `p_failure_detail` only when a listing failure has a recorded cause; every other call is the
  16-argument call. A new build on the OLD schema therefore works except for that one case, which is why the order
  is migrations first.
* The Lohn functions are executable by `service_role` only (the internal helper by nobody); the record RPC keeps
  `service_role` only; ownership stays `postgres`.
* Rollback fidelity: forward apply, then both rollback scripts, returned a schema fingerprint identical to the
  starting one (all public functions: definition md5, owner, ACL, security definer, `search_path`; column
  privileges and constraints of `applicant_zvoove_document_exports`): 0 differences in 478 lines. The restored
  16-argument function behaves as before (validation errors and the claim check are unchanged).

## 1. Checklist

Run from the application checkout on the server, in order. **STOP** means: do not continue and do not "fix
forward"; decide at the rollback tree (section 2). `P` below is
`docker exec -i supabase-db psql -U postgres -At -v ON_ERROR_STOP=1`.

| # | Step and exact command | Expected | STOP when |
|---|---|---|---|
| R0 | Owner approval for this rollout and a short window (no export running) | recorded | missing |
| R1 | Record the rollback target: `git rev-parse HEAD` and `systemctl is-active powerpeople-onboarding.service` | the commit `9081531…`, `active` (write both down) | cannot be read, or another commit than expected |
| R2 | CI on the exact commit to deploy: Quality, Integration and E2E all `success` (`gh run list --branch main --limit 3`, or the Actions page) | three successes on that SHA | any failed, cancelled or pending |
| R3 | Status before: `$P < docs/rollout-lohn-archiv-failure-detail/migration-status.sql` (file from the new checkout, see R6; or paste it) | Lohn `f,f,f,f`; `lifecycle_v2_present t`; `failure_detail_column f`; overloads `1` ending `p_source_documents jsonb`; `claimed_links 0`, `open_attempts 0`; switches all `false` / unchanged values; save the output | any difference, `claimed_links` or `open_attempts` above 0 (wait or reconcile first) |
| R4 | **Backup** (writes only to the backup directory):<br>`TS=$(date -u +%Y%m%dT%H%M%SZ); D=~/backups/pp-before-lohn-archiv-failuredetail-$TS; mkdir -m 700 "$D"`<br>`docker exec supabase-db pg_dump -U postgres -Fc postgres > "$D/full.dump"`<br>`( cd "$D" && sha256sum full.dump > full.dump.sha256 && sha256sum -c full.dump.sha256 )`<br>`docker exec -i supabase-db pg_restore --list < "$D/full.dump" \| wc -l` | `full.dump: OK`; a non-zero table-of-contents count. The throw-away restore proof of `docs/task3-rollout/backup-and-restore-check.md` is the stronger check and is recommended. | checksum fails or count is 0 |
| R5 | Fetch the verified commit: `git fetch origin && git checkout --detach <sha>`. Then decide on `npm ci`: `git diff --stat 908153180449ff120a1075d6d764610ab08fd0d5 <sha> -- package.json package-lock.json` | empty output = no dependency change: **skip `npm ci`** (node_modules stay untouched underneath the running service) | non-empty: `npm ci` is then required, see the note below |
| R6 | **Migrations**, in this order, each in its own transaction:<br>`$P -1 < supabase/migrations/20261126090000_lohn_archive_views.sql`<br>`$P -1 < supabase/migrations/20261126100000_zvoove_document_export_failure_detail.sql` | each prints its statements and no `ERROR` | any error: STOP (a failed file leaves that migration unapplied; the one before stays) |
| R7 | Status after: `$P < docs/rollout-lohn-archiv-failure-detail/migration-status.sql` | Lohn `t,t,t,t`; `lifecycle_v2_present t`; `failure_detail_column t`; overloads `1` ending `p_source_documents jsonb, p_failure_detail text`; all five functions `service_role t`, `anon f`, `authenticated f`, owner `postgres` (the internal helper shows `f` for service_role by design); switches identical to R3 | anything else |
| R8 | The still-running OLD build works against the new schema: open the Office dashboard and one applicant detail page (read only) | both load | any 5xx |
| R9 | **Build** (the established in-place build; `.next` is replaced by it): `npm run build` | build succeeds | build fails: do NOT restart; the old process keeps running from memory only until the next module load, so go straight to rollback A or retry the build once |
| R10 | Restart (owner, sudo): `sudo systemctl restart powerpeople-onboarding.service`; then `systemctl is-active powerpeople-onboarding.service` | `active` | not active within a minute |
| R11 | Smoke tests, read only (section 4) | all pass | any failure |
| R12 | Final status and journal (section 4, last two items), then record the deployed SHA | clean | see section 2 |

Note on R5/R9. The established procedure builds in place while the service runs (G3 in the TASK3 runbook), and
that is what R9 does. Skipping `npm ci` removes the larger part of the risk (no `node_modules` replacement), and
`npm run build` rewrites only `.next`; keep the time between R9 and R10 short, and do R9 only after the migrations
and R8. An optional lower-risk variant that is **not** an established step and needs the owner's separate
approval: build in a second checkout (`git worktree add ~/pp-build <sha>`, copy `.env.local`, symlink
`node_modules` to the application's, `npm run build` there), then immediately before R10 copy only its `.next`
over the application's (`rsync -a --delete ~/pp-build/.next/ <app dir>/.next/`) so the mixed state lasts seconds.

## 2. Rollback tree (smallest layer that fixes the problem)

| Trigger | Action |
|---|---|
| Application misbehaves after R10 (5xx, Office or Lohn page errors) and the database is fine | **A. Application rollback**: `git checkout --detach <commit from R1>`, `npm run build`, owner restarts. The old build works against the new schema (rehearsed); nothing in the database changes. |
| Lohn Archiv must be withdrawn but the rest stays | Do A first, then `$P -1 -v confirm_lohn_archive_rollback=1 < docs/rollout-lohn-archiv-failure-detail/rollback-lohn-archive.sql` (drops the four functions only) |
| The `failure_detail` schema change must be withdrawn (rarely needed: the old build does not need it gone) | Do A first (the new build would send `p_failure_detail` and the 16-argument function would reject it), then `$P -1 -v confirm_failure_detail_rollback=1 < docs/rollout-lohn-archiv-failure-detail/rollback-failure-detail.sql`. It prints how many `failure_detail` values will be discarded; nothing else is lost. |
| Migration R6 failed on the first file | Nothing was applied; stay on the old build; investigate. |
| Migration R6 failed on the second file | The Lohn migration stays applied (harmless to the old build); stay on the old build; investigate. |
| Data damage suspected | Stop; do not improvise. Restore from the R4 dump into a throw-away container first (`backup-and-restore-check.md`), then decide. |

Both rollback scripts refuse to run without their `-v confirm_…=1` flag, change nothing else, and live in `docs/`
(never in `supabase/migrations`). After any rollback run `migration-status.sql`; it should show the R3 state.

## 3. Milli's three documents (separate approval, after R12)

Only after the owner approves it separately. Applicant `6f2ece46-4abc-4694-9101-5ecdf7bd3ba5`.

1. Confirm the running build includes the fix: `git rev-parse HEAD` is the deployed SHA of R5 (or newer) and the
   service restarted after R6.
2. Read-only state check (SQL): her link is `employee / 100007205`; her three documents are `verified`; there is no
   `success` export row for the employee target for them.
3. One transfer by Office ("Neue Dokumente an zvoove übertragen"). Do not click twice.
4. Expected: the comparison runs first (her earlier exports went to the candidate record). A byte-identical GB or AE
   file already on the employee record is adopted without an upload; a file with no match is uploaded once and
   verified by SHA-256.
5. Read-only check afterwards: new rows are `success`, or `failed` with `failure_stage`, `error_code` and
   `failure_detail`; no `reconciliation_required`; count `success` rows per route (no duplicates).
6. STOP and do not retry if any row is `reconciliation_required` or the transfer fails again: `failure_detail`
   names the cause. Never reset a status or call zvoove by hand.

## 4. Smoke tests (read only; do not click anything that writes on real data)

1. Office dashboard and one applicant detail page load; the Documents section shows the review status and the
   export status separately.
2. Lohn dashboard: `/lohn/archive` loads with Archiv, Aufbewahrung and Löschprüfung; the counts match Office for the
   same branch; one archived applicant opens (`/lohn/archive/<id>`); there are no restore, delete, manual archive or
   routing controls.
3. A Lohn user of another branch sees none of the first branch's applicants.
4. `systemctl list-timers` shows exactly the timers listed before R1; no timer was added or changed.
5. `journalctl -u powerpeople-onboarding.service --since "<restart time>" | grep -c "zvoove_export_record_document_result_failed"` is `0`, and there are no new 5xx.
6. `$P < docs/rollout-lohn-archiv-failure-detail/migration-status.sql` still matches R7, and the switches section
   is identical to R3 (retention handoff and deletion `false`).

## Files

| File | Purpose |
|---|---|
| `migration-status.sql` | read-only; used for R3, R7 and after any rollback |
| `rollback-lohn-archive.sql` | manual, confirmation-gated; drops the four Lohn functions |
| `rollback-failure-detail.sql` | manual, confirmation-gated; restores the 16-argument RPC and removes `failure_detail` |
