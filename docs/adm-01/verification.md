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

## Archive browser test that fails locally

`tests/e2e/lohn-archive-management.spec.ts`, "Office archives an applicant that has not been exported ...".

- **Failing assertion:** `expect(page.getByRole("status").filter({ hasText: "Archiviert seit" })).toBeVisible({ timeout: 15_000 })`.
- **Expected:** after confirming the dialog, the page shows the archive banner and no archive button.
- **Actual:** the dialog closes, but the page keeps the old content with the "Archivieren" button.
- **Database:** correct. The archive row exists with source `manual` and the entered reason.
- **Network:** the Server Action returns 200; the `router.refresh()` request that follows receives 200 and is then aborted by the browser (`net::ERR_ABORTED`), so the new page is never applied. A manual reload shows the banner, and the rest of the test then passes.
- **Where:** application (client router behaviour in a production build), not the fixture or the database. The assertion is correct. Why the router drops the request was not determined; the same effect is described in `docs/known-issue-office-verlauf-stale-after-transition.md` and in `components/staff-edit/reload.ts`.
- **Reproduction:** every local attempt on macOS, also with the untouched baseline application on the baseline database. The baseline CI run (Linux) passed it in both browser projects.
- **Production:** the same code runs there, so it can occur; how often is unknown. Display only: archiving succeeds. A second click answers that the applicant is already archived.
- **Proposed correction (not applied, needs approval):** in `components/office/archive-applicant-button.tsx` replace `router.refresh()` with a full reload (`reloadPage()` from `components/staff-edit/reload.ts`). Tried temporarily: all 12 tests of the file passed. The change was reverted.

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

CI results are on the pull request.
