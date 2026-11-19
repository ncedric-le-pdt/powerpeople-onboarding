# Compatibility rehearsal: deployed application against the TASK3 schema

Question: between applying the migrations (G7) and restarting the new build (G9) the **currently deployed**
application runs against the new schema. Does it keep working?

## Setup (isolated, nothing near production)

* Deployed application: commit `284211c` (read-only `git rev-parse HEAD` on the server; clean working tree).
* A separate worktree at exactly that commit, its own dependencies, a scratch local Supabase stack.
* Database: that commit's own migrations (= production's schema outside the undeployed Belehrungen files) **plus the
  five TASK3 files** from `main` (`20261120090000` to `20261120130000`; the fifth is the `partial_success` handling).
* The deployed commit's own test suites run unchanged against it: all integration tests, and the Playwright specs
  for the Office dashboard, applicant list, detail, navigation, export, updates queue, invitations, global
  export history, document reminders and the Lohn portal (production build of the old code).

## Result (2026-11-19, all five TASK3 migrations; identical to the earlier four-migration run on 2026-11-18)

| Suite | Passed | Failed | Cause of the failures |
|---|---|---|---|
| Integration (old code, new schema) | 2,324 | 2 | both in `office-dashboard`: the "Exportiert" list now means "six latest successful direct zvoove exports" |
| Playwright, Office + Lohn (old code, new schema) | 65 | 1 (+1 not run, depends on it) | `office-dashboard`: expects the heading "Exportiert" listing an applicant that only has the workflow flag `exported` |

So **every failure is the intended TASK3 change to the dashboard export section**, nothing else. In particular the
old application's calls still work: `office_list_applicants` (the new `p_operational_view` parameter has a default,
so a call with the old nine named arguments resolves to the new function), `office_get_dashboard_summary`
(same signature and shape; the fifth migration replaces it again with the same signature and shape), the update queue, the reminder and invitation claims, export recording and the Lohn
screens.

What the old build does differently against the new schema (expected, not a fault):

* The old dashboard section keeps its old heading "Exportiert" but shows the new content (the six most recent
  direct zvoove exports) until the new build is live.
* It knows nothing about outcomes or the archive: it does not show their buttons, and it never lists archived or
  outcome applicants (the database filters them), so no applicant appears that should not.
* New exports for an applicant with an outcome or an archive are refused by the database even if the old UI
  offers them; with nothing archived or marked yet (which is the case right after the migrations) there is no
  such applicant.

Conclusion: migrations first, application second is safe; the application rollback (tree A) is also safe because the
old build works against the new schema.

## Reproduce

Build a scratch database from the deployed commit's `supabase/migrations` plus the five TASK3 files, run
`npx vitest run tests/integration --no-file-parallelism` and the Playwright specs listed above from that
worktree. Run integration files one at a time: a few dashboard tests compare global counts and fail when files run
in parallel (test isolation, unrelated to TASK3).
