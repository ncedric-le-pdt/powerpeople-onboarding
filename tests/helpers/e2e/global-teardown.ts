import { createTestDatabasePool } from "../database";
import { countSyntheticLeaks, hasAnyLeak } from "./cleanup";

/**
 * Runs once after the entire E2E suite finishes (Playwright's
 * globalTeardown), independent of every individual spec's own
 * `tracker` fixture cleanup — the automated equivalent of Ticket
 * 5.12.5 section 15's "after the suite, verify with direct local SQL"
 * step, rather than something only ever run by hand. Throws (failing
 * the run loudly) if any synthetic row was left behind; never deletes
 * anything itself, so a real leak is never silently swept away.
 */
export default async function globalTeardown() {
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
