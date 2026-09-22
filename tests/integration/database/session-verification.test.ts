import { afterEach, beforeAll, afterAll, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { assertSafeTestEnvironment } from "../../helpers/environment";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

vi.mock("server-only", () => ({}));

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// This calls the real verifyApplicantSession() (createAdminClient()
// internally, reading the app's own NEXT_PUBLIC_SUPABASE_URL /
// SUPABASE_SECRET_KEY / SUPABASE_INTERNAL_URL — not the TEST_* vars
// every RPC-level test in this suite uses), so it needs the identical
// app-namespace env shim already established for exactly this reason —
// see tests/integration/database/zvoove-inbound.test.ts's own
// "targeted invitation processing" describe block and its Pipeline
// E2E block, both of which document the same requirement.
describe.skipIf(!hasIsolatedTestEnvironment)("verifyApplicantSession", () => {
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

  async function importRealVerifyApplicantSession() {
    // Imported dynamically, after the env shim above has already run —
    // the module (and its own "server-only" import) must not be
    // evaluated before NEXT_PUBLIC_SUPABASE_URL/SUPABASE_SECRET_KEY are
    // in place, since some of its sibling modules read env at call
    // time, not import time, but this keeps the ordering unambiguous.
    const mod = await import("@/lib/applicants/session-verification");
    return mod.verifyApplicantSession;
  }

  test("returns firstName once personal-data has been saved", async () => {
    const verifyApplicantSession = await importRealVerifyApplicantSession();
    const applicant = await createSyntheticApplicant(client);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicant.applicantId, { firstName: "Anaïs", nationality: "Deutschland" }),
    );

    const result = await verifyApplicantSession(applicant.resumeTokenId, applicant.resumeToken);

    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error("unreachable");
    expect(result.firstName).toBe("Anaïs");
  });

  test("returns firstName: null before any personal-data has been saved — never throws, never a placeholder string", async () => {
    const verifyApplicantSession = await importRealVerifyApplicantSession();
    const applicant = await createSyntheticApplicant(client);
    tracker.track(applicant.applicantId);

    const result = await verifyApplicantSession(applicant.resumeTokenId, applicant.resumeToken);

    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error("unreachable");
    expect(result.firstName).toBeNull();
  });

  test("cross-applicant isolation: applicant A's resumeTokenId with applicant B's raw token is denied, and never returns A's firstName", async () => {
    const verifyApplicantSession = await importRealVerifyApplicantSession();
    const applicantA = await createSyntheticApplicant(client);
    tracker.track(applicantA.applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicantA.applicantId, { firstName: "Applicant-A", nationality: "Deutschland" }),
    );
    const applicantB = await createSyntheticApplicant(client);
    tracker.track(applicantB.applicantId);

    const result = await verifyApplicantSession(applicantA.resumeTokenId, applicantB.resumeToken);

    expect(result.valid).toBe(false);
  });

  test("cross-applicant isolation holds even when both applicants have saved a firstName", async () => {
    const verifyApplicantSession = await importRealVerifyApplicantSession();
    const applicantA = await createSyntheticApplicant(client);
    tracker.track(applicantA.applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicantA.applicantId, { firstName: "Applicant-A", nationality: "Deutschland" }),
    );
    const applicantB = await createSyntheticApplicant(client);
    tracker.track(applicantB.applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicantB.applicantId, { firstName: "Applicant-B", nationality: "Deutschland" }),
    );

    // B's own token against B's own id: valid, returns exactly B's name.
    const ownResult = await verifyApplicantSession(applicantB.resumeTokenId, applicantB.resumeToken);
    expect(ownResult.valid).toBe(true);
    if (!ownResult.valid) throw new Error("unreachable");
    expect(ownResult.firstName).toBe("Applicant-B");

    // A's id with B's token: denied outright — never a leaked name from
    // either applicant.
    const crossResult = await verifyApplicantSession(applicantA.resumeTokenId, applicantB.resumeToken);
    expect(crossResult.valid).toBe(false);
  });
});
