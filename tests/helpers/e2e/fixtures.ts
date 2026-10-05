import { test as base } from "@playwright/test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestServiceRoleClient, createTestDatabasePool } from "../database";
import { TestApplicantTracker } from "../test-data";

// Playwright's own fixture-teardown guarantee is what makes this the
// right place for cleanup: the code after `use()` below always runs,
// even when the test itself fails or times out — matching Ticket
// 5.12.5's "cleanup must run even after test failure" requirement
// without every spec file needing its own try/finally.
type E2eWorkerFixtures = {
  serviceClient: SupabaseClient;
  dbPool: Pool;
};

type E2eTestFixtures = {
  tracker: TestApplicantTracker;
};

export const test = base.extend<E2eTestFixtures, E2eWorkerFixtures>({
  // Worker-scoped (created once per parallel worker, not once per
  // test) — a Supabase client and a pg connection pool are both safe to
  // share across the many tests one worker runs sequentially, and
  // opening a fresh Postgres connection per test would needlessly slow
  // down a suite this size.
  serviceClient: [
    async ({}, use) => {
      const client = createTestServiceRoleClient();
      await use(client);
    },
    { scope: "worker" },
  ],
  dbPool: [
    async ({}, use) => {
      const pool = createTestDatabasePool();
      await use(pool);
      await pool.end();
    },
    { scope: "worker" },
  ],

  // Test-scoped — every test gets its own tracker so one test's cleanup
  // can never touch another concurrently-running test's synthetic rows.
  tracker: async ({ serviceClient, dbPool }, use) => {
    const tracker = new TestApplicantTracker();
    await use(tracker);

    // Browser-driven uploads go through the real UI, which by design
    // never sends storage_path to the client (see document-service.ts's
    // own comment on this) — so a spec can never call
    // tracker.trackStoragePath() itself for a file it uploaded. Instead,
    // look up every storage_path belonging to a tracked applicant
    // directly from the database (a privileged, test-only read) right
    // before cleanup, so real Storage objects never leak just because
    // the test itself couldn't have known their path.
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      const { rows } = await dbPool.query(
        "select storage_path from public.applicant_documents where applicant_id = any($1::uuid[])",
        [applicantIds],
      );
      for (const row of rows as { storage_path: string }[]) {
        tracker.trackStoragePath(row.storage_path);
      }

      // Ticket 3: applicant_belehrungen has the same "browser-driven,
      // server never reveals the path to the client" shape as documents
      // above, plus a stricter one — its applicant_id FK is ON DELETE
      // RESTRICT (Ticket 1, deliberately — see that migration's own
      // header), not CASCADE, so tracker.cleanup()'s own
      // `delete from applicants` would otherwise fail outright with a
      // foreign_key_violation whenever a spec generates a Belehrung.
      // Both the Storage object and the row itself must be removed here,
      // before tracker.cleanup() ever runs — exactly like
      // tests/integration/database/belehrung-data-model.test.ts's own
      // afterEach already does for the (non-E2E) integration suite.
      const belehrungRows = await dbPool.query(
        "select generated_storage_path from public.applicant_belehrungen where applicant_id = any($1::uuid[])",
        [applicantIds],
      );
      for (const row of belehrungRows.rows as { generated_storage_path: string }[]) {
        tracker.trackStoragePath(row.generated_storage_path);
      }
      await dbPool.query("delete from public.applicant_belehrungen where applicant_id = any($1::uuid[])", [
        applicantIds,
      ]);
    }

    await tracker.cleanup(serviceClient, dbPool);
  },
});

export { expect } from "@playwright/test";
