import { afterEach, beforeAll, afterAll, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { assertSafeTestEnvironment } from "../../helpers/environment";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidBankDetails } from "../../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

vi.mock("server-only", () => ({}));

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Ticket P1-A3 — fetchPpExportFields selects columns by name through an
// untyped client, so a wrong column name would only surface at runtime
// (every export failing as unexpected_error). This pins the select
// against the real schema. Same app-namespace env shim as
// session-verification.test.ts, since createAdminClient() reads the
// app's own env vars.
describe.skipIf(!hasIsolatedTestEnvironment)("fetchPpExportFields", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  const ENV_KEYS_TO_RESTORE = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_INTERNAL_URL"] as const;
  let originalEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    const testConfig = assertSafeTestEnvironment();
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();

    originalEnv = Object.fromEntries(ENV_KEYS_TO_RESTORE.map((key) => [key, process.env[key]]));
    process.env.NEXT_PUBLIC_SUPABASE_URL = testConfig.supabaseUrl;
    process.env.SUPABASE_SECRET_KEY = testConfig.serviceRoleKey;
    delete process.env.SUPABASE_INTERNAL_URL;
  });

  afterAll(async () => {
    for (const key of ENV_KEYS_TO_RESTORE) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await dbPool.end();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  async function fetchPpExportFields(applicantId: string) {
    const mod = await import("@/lib/zvoove/outbound/pp-fields");
    return mod.fetchPpExportFields(applicantId);
  }

  test("returns the stored Sozialversicherungsnummer (synthetic value)", async () => {
    const applicant = await createSyntheticApplicant(client);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidBankDetails(client, applicant.applicantId, { socialSecurityNumber: "65170839J003" }));

    const fields = await fetchPpExportFields(applicant.applicantId);

    expect(fields).not.toBeNull();
    expect(fields?.socialSecurityNumber).toBe("65170839J003");
  });

  test("returns null when the applicant has none", async () => {
    const applicant = await createSyntheticApplicant(client);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidBankDetails(client, applicant.applicantId));

    const fields = await fetchPpExportFields(applicant.applicantId);

    expect(fields).not.toBeNull();
    expect(fields?.socialSecurityNumber).toBeNull();
  });
});
