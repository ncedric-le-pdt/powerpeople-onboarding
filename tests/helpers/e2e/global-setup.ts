import { createTestServiceRoleClient } from "../database";
import { ensureTestOfficeUser } from "../office-fixtures";

/**
 * Runs once before the entire E2E suite. Provisions the one shared test
 * Office account tests/e2e/office-auth.spec.ts signs in with, through
 * the real Admin API (never a direct SQL insert into auth.users — see
 * office-fixtures.ts). Idempotent, so it's safe against a local DB that
 * wasn't freshly reset between runs.
 *
 * Credentials come from TEST_OFFICE_EMAIL/TEST_OFFICE_PASSWORD — the
 * same env-var contract as every other TEST_* value in .env.test.local
 * (see .env.example), never generated or written to any file. Specs
 * read the same two env vars directly; nothing is handed off between
 * this setup step and the specs via disk.
 */
export default async function globalSetup() {
  const email = process.env.TEST_OFFICE_EMAIL;
  const password = process.env.TEST_OFFICE_PASSWORD;

  if (!email || !password) {
    throw new Error(
      "TEST_OFFICE_EMAIL and TEST_OFFICE_PASSWORD must both be set to run the E2E suite — " +
        "see .env.example for the full test-environment variable contract.",
    );
  }

  const client = createTestServiceRoleClient();
  await ensureTestOfficeUser(client, { email, password, fullName: "E2E Test Office User" });
  // The production cutover step: automatic receipt generation is only active once explicitly activated.
  await client.rpc("activate_receipt_rollout");
}
