import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import {
  assertSafeTestEnvironment,
  UnsafeTestEnvironmentError,
} from "../../helpers/environment";
import { createTestServiceRoleClient } from "../../helpers/database";
import { generateSyntheticApplicantEmail, TestApplicantTracker } from "../../helpers/test-data";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Infrastructure smoke test (Ticket 5.12.1). This project has no
// isolated local Supabase stack checked in (no supabase/config.toml) —
// only a single project linked via `supabase link`, used throughout
// prior tickets for manual synthetic-applicant testing but never proven
// to be a dedicated, disposable test project. Per this ticket's
// instructions, the harness must not be pointed at that project without
// explicit proof it is safe, so the database-mutation test below skips
// unless a real isolated environment is explicitly configured (see
// .env.example for the required TEST_* variables). Full RPC/business
// -rule integration coverage belongs to Ticket 5.12.3.
describe("assertSafeTestEnvironment", () => {
  test('throws when TEST_ENVIRONMENT is not "true"', () => {
    const original = process.env.TEST_ENVIRONMENT;
    delete process.env.TEST_ENVIRONMENT;
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      if (original === undefined) {
        delete process.env.TEST_ENVIRONMENT;
      } else {
        process.env.TEST_ENVIRONMENT = original;
      }
    }
  });

  test("throws when required TEST_SUPABASE_* variables are missing", () => {
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    delete process.env.TEST_SUPABASE_URL;
    delete process.env.TEST_SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.TEST_SUPABASE_ANON_KEY;
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });

  test("throws when TEST_SUPABASE_URL matches NEXT_PUBLIC_SUPABASE_URL", () => {
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    process.env.TEST_SUPABASE_URL = "https://example-project.supabase.co";
    process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example-project.supabase.co";
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)(
  "database harness (requires TEST_ENVIRONMENT=true + TEST_SUPABASE_* pointed at a dedicated test project)",
  () => {
    const tracker = new TestApplicantTracker();

    afterEach(async () => {
      const client = createTestServiceRoleClient();
      await tracker.cleanup(client);
    });

    test("creates one synthetic applicant via create_applicant_session and cleans it up", async () => {
      const client = createTestServiceRoleClient();
      const email = generateSyntheticApplicantEmail();

      const { data: applicantId, error } = await client.rpc("create_applicant_session", {
        p_email: email,
        p_phone: "+49 151 00000000",
        p_resume_token_hash: `test-harness-${randomUUID()}`,
        p_resume_token_id: randomUUID(),
      });

      expect(error).toBeNull();
      expect(applicantId).toBeTruthy();
      tracker.track(applicantId as string);

      const { data: rows, error: selectError } = await client
        .from("applicants")
        .select("id, email, status")
        .eq("id", applicantId);

      expect(selectError).toBeNull();
      expect(rows).toHaveLength(1);
      expect(rows?.[0]?.email).toBe(email.toLowerCase());
    });
  },
);

if (!hasIsolatedTestEnvironment) {
  test.skip(
    "database harness skipped: set TEST_ENVIRONMENT=true and TEST_SUPABASE_* to run against a dedicated test project",
    () => {},
  );
}
