# ADM-01 verification notes

## Skipped integration tests (5, unchanged from the baseline)

Each is a tripwire declared with `test.runIf(process.env.CI === "true" && !hasIsolatedTestEnvironment)`: it runs, and fails, only if CI lacks the isolated database, so that suites cannot be skipped silently. With the database present it is skipped, locally and in CI (baseline CI run 45697484752: 2849 passed, 5 skipped).

| File | Tripwire for |
|---|---|
| `submission-snapshot.test.ts` | EIN-01B |
| `submission-bank-evidence.test.ts` | EIN-01C |
| `submission-review-guard.test.ts` | EIN-01C review guard |
| `submission-receipts.test.ts` | EIN-02 |
| `bank-details-validation.test.ts` | BANK-01 |

## Integration files in parallel

Locally, parallel files interfere through shared tables and settings: 27 failures with M1 and 61 on the untouched baseline. One file at a time everything passes. The baseline CI run passed in parallel. CI is unchanged.

## Changed test expectations

| Test | Before | After | Effect |
|---|---|---|---|
| document completion and "Nicht erforderlich" suites | Office user performs the action | Administrator performs it; Office users asserted refused | stronger |
| `branch-access-control` | Mannheim account could set up and verify in Hannover by naming the branch | refused, asserted; setup uses an account allowed there | stronger |
| `zvoove-document-evidence-recovery` | other branch's account could take a claim, resolution refused | claim refused too; resolution refusal still asserted | stronger |
| `zvoove-export-foundation`, E2E workflow spec | unknown actor failed later (`23503`) or was ignored (`P0003` expected with a zero id) | unknown actor refused first (`P0002`); the workflow spec uses a real account for its `P0003` case | preserved |
| `staff-corrections-security` | role `admin` is invalid | role `root` is invalid | preserved; `admin` is now a role |
| `office-users`, `permissions` | old result shape and signature | role in the result, new signature | preserved |
| export activity, incremental export | setup in another branch with the Mannheim account | setup with an Administrator | setup only |
| `receipt/render` | 10 s timeout | 30 s for that file; assertions unchanged | one test takes 4 to 6 s alone and exceeded 10 s under load ("Test timed out in 10000ms") |

## Archive browser test that failed locally (corrected)

`tests/e2e/lohn-archive-management.spec.ts`, "Office archives an applicant that has not been exported ...".

- **Failing assertion:** `expect(page.getByRole("status").filter({ hasText: "Archiviert seit" })).toBeVisible({ timeout: 15_000 })`.
- **Expected:** after confirming the dialog, the page shows the archive banner and no archive button.
- **Actual:** the dialog closes, but the page keeps the old content with the "Archivieren" button.
- **Database:** correct. The archive row exists with source `manual` and the entered reason.
- **Network:** the Server Action returns 200; the `router.refresh()` request that follows receives 200 and is then aborted by the browser (`net::ERR_ABORTED`), so the new page is never applied. A manual reload shows the banner, and the rest of the test then passes.
- **Where:** application (client router behaviour in a production build), not the fixture or the database. The assertion is correct. Why the router drops the request was not determined; the same effect is described in `docs/known-issue-office-verlauf-stale-after-transition.md` and in `components/staff-edit/reload.ts`.
- **Reproduction:** every local attempt on macOS, also with the untouched baseline application on the baseline database. The baseline CI run (Linux) passed it in both browser projects.
- **Production:** the same code runs there, so it can occur; how often is unknown. Display only: archiving succeeds. A second click answers that the applicant is already archived.
- **Correction (approved and applied):** after a confirmed success, `components/office/archive-applicant-button.tsx` reloads the page (`reloadPage()` from `components/staff-edit/reload.ts`) instead of `router.refresh()`, and the "Archivieren" button stays disabled while it reloads. The server action and authorization are unchanged. A failure shows the error and does not reload. The browser specification is unchanged; all 12 tests passed locally in both projects. The component test now expects the reload instead of the refresh and also covers the disabled button and a failed request.

## Final local results (2026-11-26, macOS, isolated stack)

| Check | Result |
|---|---|
| TypeScript, production build | pass |
| Lint | 0 errors, 1 warning that predates ADM-01 (`test-data-cleanup.test.ts`) |
| Unit | 4383 passed |
| Component | 1524 passed and **1 failed** in the final run; the failing name was not captured. 7 further runs (3 alone, 4 with the unit suite running alongside) passed all 1525. Unexplained |
| Integration, one file at a time | 2934 passed, 5 skipped |
| Browser, full suite | 552 passed, 2 failed (the archive test above, both projects), 8 not run because they follow it |
| Browser, those 8 plus the other 2 of that file | 10 passed |
| Previous application on M1 | 80 passed (rollback spec and selected previous specs) |

## CI on commit `380d3bb` (before the archive correction)

Run 45817333253: TypeScript, lint (0 errors, 1 older warning), unit 4383 passed, component 1525 passed, build; integration 2934 passed, 5 skipped (parallel files); browser 562 passed. Later commits: see the pull request.

## After the archive correction (local)

TypeScript pass; lint 0 errors, 1 older warning; unit 4383 passed; component 1526 passed; `lohn-archive-management.spec.ts` 12 passed.

The one component failure in the earlier local run did not recur here or in CI. Its test name was not captured, so it stays unexplained.

## After merging `main` (`7c7ed08`, LCM-01) into the branch (local)

TypeScript pass; lint 0 errors, 1 older warning; unit 4383 passed; integration, one file at a time, 2971 passed, 5 skipped.

Component: the first full run had one failure, `find-in-table.test.tsx`, "clearing the search removes highlights and the URL state; an empty field never navigates or scrolls" (the scroll spy was called once after being cleared). It failed again in 1 of 5 runs of that file alone; a second full run passed all 1526. Neither ADM-01 nor the merge changes that test or the find feature. The likely cause is that the initial scroll can run after the test has cleared the spy; not confirmed, and the test is unchanged. It may or may not be the earlier unnamed failure.

## Behaviour under production's default privileges (isolated database, 2026-11-26)

With legacy default privileges and the browser grants reported by Part A1 recreated on a database at `b32a5f5`, applying the LCM-01 file changed no browser privilege, and M1 then added none; it removed both browser roles' table privileges on `office_users` (authenticated keeps the four columns). Fixing the existing grants is SEC-01, not part of M1.

## Administrator provisioning rehearsal (isolated local stack, 2026-11-26)

`scripts/adm-01/provision-admin.sh`, driven through a terminal against a freshly reset database:

| Case | Result |
|---|---|
| passwords differ; short password | refused, nothing created |
| success (name with apostrophe, umlaut and shell characters) | one sign-in, one active `admin` row without branch, name stored as typed |
| same address again | refused by Auth, nothing changed |
| role grant forced to fail | reports the id of the sign-in left without access |
| API address not local; database container missing | stops before creating anything |
| provisioned account in the browser | sign-in, branch selection, sign-out, `/office` then redirects to sign-in |

Neither the password nor the application key appeared in the script output. Not rehearsed: the stop for a missing migration, and the server's own `.env.local`.

The rehearsal replaced the earlier hand-typed instructions, which named a `SUPABASE_URL` variable the application's environment file does not use, and whose `\prompt` would have consumed the next pasted line.

## Final Part B and Part C commands (isolated database, 2026-11-26)

Run as documented on `b32a5f5` plus the LCM-01 file, with the reported legacy grants, a stand-in `rls_auto_enable()` and no ledger table: B2 `PREFLIGHT OK`, also after SEC-01 A; M1 applied by the Part C command; the after-check `PREFLIGHT OK`. B2 reports `PREFLIGHT FAILED` after M1 and without the LCM-01 file. CI on `8c7007b` (main merged): all checks passed.

## SEC-01 A in production (owner report, 2026-11-27)

Merge commit `adbb1345d1fdab84b782aae97f8994e480d36b82`, CI passed. Database verification after applying the migration passed completely.

Application log check: **pending operational observation**, not a deployment failure. `systemctl cat` needed `sudo`; after that correction the journal query succeeded and returned `INCONCLUSIVE: no log lines since 2026-11-27 01:47:28`. Repeat the check once the service has logged entries.

