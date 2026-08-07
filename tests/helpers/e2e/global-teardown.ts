import { createTestDatabasePool, createTestServiceRoleClient } from "../database";
import { deleteTestOfficeUser } from "../office-fixtures";
import { countSyntheticLeaks, hasAnyLeak } from "./cleanup";

/**
 * Runs once after the entire E2E suite finishes (Playwright's
 * globalTeardown), independent of every individual spec's own
 * `tracker` fixture cleanup — the automated equivalent of Ticket
 * 5.12.5 section 15's "after the suite, verify with direct local SQL"
 * step, rather than something only ever run by hand. Throws (failing
 * the run loudly) if any synthetic row was left behind; never deletes
 * anything itself, so a real leak is never silently swept away.
 *
 * The one exception is the shared test Office account global-setup.ts
 * provisions (Ticket 5.13.1) — that account is deliberately deleted
 * here rather than merely reported, same lookup-by-email mechanism as
 * creation, so no id needs to be handed off between the two processes.
 */
export default async function globalTeardown() {
  const email = process.env.TEST_OFFICE_EMAIL;
  if (email) {
    const client = createTestServiceRoleClient();
    await deleteTestOfficeUser(client, email);
  }

  const pool = createTestDatabasePool();
  try {
    const report = await countSyntheticLeaks(pool);
    if (hasAnyLeak(report)) {
      throw new Error(
        `E2E suite left synthetic data behind: ${JSON.stringify(report)}. ` +
          "Every spec's own `tracker` fixture should have cleaned this up already.",
      );
    }
  } finally {
    await pool.end();
  }
}
