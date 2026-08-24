import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import {
  assertSafeTestEnvironment,
  UnsafeTestEnvironmentError,
} from "../../helpers/environment";
import { createTestServiceRoleClient, createTestDatabasePool } from "../../helpers/database";
import { generateSyntheticApplicantEmail, TestApplicantTracker } from "../../helpers/test-data";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Ticket 5.12.3: this project now has a real local Supabase stack
// (supabase/config.toml, `supabase start`), so with .env.test.local
// populated from `supabase status`, hasIsolatedTestEnvironment is true
// and the database-mutation test below runs for real against the local
// stack — never against the project linked via `supabase link`, which
// assertSafeTestEnvironment's localhost-only check unconditionally
// rejects regardless of any other configuration.
describe("assertSafeTestEnvironment", () => {
  test('throws when TEST_ENVIRONMENT is not "true"', () => {
    const snapshot = { ...process.env };
    delete process.env.TEST_ENVIRONMENT;
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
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

  test("throws when TEST_SUPABASE_URL is a hosted Supabase project (not localhost/127.0.0.1)", () => {
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    process.env.TEST_SUPABASE_URL = "https://example-project.supabase.co";
    process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });

  test("throws for the exact class of URL the currently linked remote project would have", () => {
    // Not the real linked project's URL (never hold that value in a
    // test file) — just proves the *shape* every hosted Supabase URL
    // takes is rejected, matching "current linked remote URL must
    // always be rejected."
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    process.env.TEST_SUPABASE_URL = "https://abcdefghijklmnopqrst.supabase.co";
    process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });

  test.each(["http://127.0.0.1:54321", "http://localhost:54321"])(
    "accepts a local URL (%s) when everything else is valid",
    (url) => {
      const snapshot = { ...process.env };
      process.env.TEST_ENVIRONMENT = "true";
      process.env.TEST_SUPABASE_URL = url;
      process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
      process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_INTERNAL_URL;
      try {
        expect(() => assertSafeTestEnvironment()).not.toThrow();
      } finally {
        process.env = snapshot;
      }
    },
  );

  test("throws when TEST_SUPABASE_URL has the same origin as NEXT_PUBLIC_SUPABASE_URL (defense-in-depth)", () => {
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    process.env.TEST_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });

  test("throws when TEST_SUPABASE_URL has the same origin as SUPABASE_INTERNAL_URL (defense-in-depth)", () => {
    // Server-side code reaches Supabase through SUPABASE_INTERNAL_URL when
    // it's set (see lib/supabase/urls.ts's getSupabaseInternalUrl), not
    // NEXT_PUBLIC_SUPABASE_URL — self-hosted production sets both to
    // different origins, so this guard must check both independently.
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    process.env.TEST_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.SUPABASE_INTERNAL_URL = "http://127.0.0.1:54321";
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });

  test("throws when TEST_DATABASE_URL is set but not local", () => {
    const snapshot = { ...process.env };
    process.env.TEST_ENVIRONMENT = "true";
    process.env.TEST_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.TEST_SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
    process.env.TEST_SUPABASE_ANON_KEY = "test-anon-key";
    process.env.TEST_DATABASE_URL = "postgresql://user:pass@some-hosted-db.example.com:5432/postgres";
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_INTERNAL_URL;
    try {
      expect(() => assertSafeTestEnvironment()).toThrow(UnsafeTestEnvironmentError);
    } finally {
      process.env = snapshot;
    }
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)(
  "database harness (requires TEST_ENVIRONMENT=true + local Supabase stack running)",
  () => {
    const tracker = new TestApplicantTracker();

    afterEach(async () => {
      const storageClient = createTestServiceRoleClient();
      const dbPool = createTestDatabasePool();
      try {
        await tracker.cleanup(storageClient, dbPool);
      } finally {
        await dbPool.end();
      }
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
    "database harness skipped: run `supabase start` and populate .env.test.local to run against the local stack",
    () => {},
  );
}
