import { describe, expect, test, beforeAll, afterAll } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createTestAnonClient, createTestServiceRoleClient } from "../../helpers/database";
import {
  ensureTestOfficeUser,
  deleteTestOfficeUser,
  generateSyntheticOfficeEmail,
} from "../../helpers/office-fixtures";
import { checkOfficeAuthorization } from "@/lib/office/authorization";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// lib/office/auth.ts's signInOfficeUser() and lib/office/session.ts's
// verifyOfficeSession() both call next/headers's cookies() internally
// (via lib/supabase/server.ts) and only work inside a real Next.js
// request — same reason lib/applicants/session-verification.ts's
// getVerifiedApplicantSession has no direct unit/integration test of its
// own. They're covered by tests/e2e/office-auth.spec.ts, through a real
// server, instead. checkOfficeAuthorization() takes its Supabase client
// as a parameter rather than constructing one internally specifically so
// it *can* be exercised directly here, against real grants/RLS — see
// lib/office/authorization.ts's own comment for why it's the one place
// office_users semantics are defined.
describe.skipIf(!hasIsolatedTestEnvironment)("office_users — RLS and grants", () => {
  let serviceRoleClient: SupabaseClient;
  let authorizedEmail: string;
  let authorizedPassword: string;
  let authorizedUserId: string;
  let authedAsOfficeUser: SupabaseClient;

  let unauthorizedEmail: string;
  let unauthorizedUserId: string;
  let authedAsUnauthorizedUser: SupabaseClient;

  beforeAll(async () => {
    serviceRoleClient = createTestServiceRoleClient();

    authorizedEmail = generateSyntheticOfficeEmail();
    authorizedPassword = `Test-${Date.now()}-!Aa1`;
    const office = await ensureTestOfficeUser(serviceRoleClient, {
      email: authorizedEmail,
      password: authorizedPassword,
      fullName: "RLS Test Office User",
    });
    authorizedUserId = office.userId;

    const anonForOfficeSignIn = createTestAnonClient();
    const { data: officeSession, error: officeSignInError } =
      await anonForOfficeSignIn.auth.signInWithPassword({
        email: authorizedEmail,
        password: authorizedPassword,
      });
    if (officeSignInError || !officeSession.session) {
      throw new Error(`Failed to sign in test office user: ${officeSignInError?.message}`);
    }
    authedAsOfficeUser = createTestAnonClient();
    await authedAsOfficeUser.auth.setSession({
      access_token: officeSession.session.access_token,
      refresh_token: officeSession.session.refresh_token,
    });

    // A Supabase Auth user with NO office_users row — authenticated, but
    // not an office user. Created directly via the Admin API (never
    // through ensureTestOfficeUser, which always provisions the row).
    unauthorizedEmail = generateSyntheticOfficeEmail();
    const unauthorizedPassword = `Test-${Date.now()}-!Bb2`;
    const { data: created, error: createError } = await serviceRoleClient.auth.admin.createUser({
      email: unauthorizedEmail,
      password: unauthorizedPassword,
      email_confirm: true,
    });
    if (createError || !created.user) {
      throw new Error(`Failed to create unauthorized test user: ${createError?.message}`);
    }
    unauthorizedUserId = created.user.id;

    const anonForUnauthorizedSignIn = createTestAnonClient();
    const { data: unauthorizedSession, error: unauthorizedSignInError } =
      await anonForUnauthorizedSignIn.auth.signInWithPassword({
        email: unauthorizedEmail,
        password: unauthorizedPassword,
      });
    if (unauthorizedSignInError || !unauthorizedSession.session) {
      throw new Error(`Failed to sign in unauthorized test user: ${unauthorizedSignInError?.message}`);
    }
    authedAsUnauthorizedUser = createTestAnonClient();
    await authedAsUnauthorizedUser.auth.setSession({
      access_token: unauthorizedSession.session.access_token,
      refresh_token: unauthorizedSession.session.refresh_token,
    });
  });

  afterAll(async () => {
    await authedAsOfficeUser?.auth.signOut();
    await authedAsUnauthorizedUser?.auth.signOut();
    await deleteTestOfficeUser(serviceRoleClient, authorizedEmail);
    if (unauthorizedUserId) {
      await serviceRoleClient.auth.admin.deleteUser(unauthorizedUserId);
    }
  });

  test("an office user can read their own row, including their authoritative branch", async () => {
    const { data, error } = await authedAsOfficeUser
      .from("office_users")
      .select("id, full_name, branch")
      .eq("id", authorizedUserId)
      .maybeSingle();

    expect(error).toBeNull();
    expect(data).toEqual({ id: authorizedUserId, full_name: "RLS Test Office User", branch: "Mannheim" });
  });

  test("an office user cannot read someone else's row (filtered by RLS, not an error)", async () => {
    const { data, error } = await authedAsUnauthorizedUser
      .from("office_users")
      .select("id, full_name, branch")
      .eq("id", authorizedUserId)
      .maybeSingle();

    expect(error).toBeNull();
    expect(data).toBeNull();
  });

  test("an anon (unauthenticated) client cannot read office_users at all", async () => {
    const anon = createTestAnonClient();
    const { error } = await anon
      .from("office_users")
      .select("id, full_name, branch")
      .eq("id", authorizedUserId)
      .maybeSingle();

    expect(error).not.toBeNull();
    expect(error?.code).toBe("42501");
  });

  test("select(*) is denied even for the owning row — only id/full_name are granted", async () => {
    const { error } = await authedAsOfficeUser
      .from("office_users")
      .select("*")
      .eq("id", authorizedUserId)
      .maybeSingle();

    expect(error).not.toBeNull();
    expect(error?.code).toBe("42501");
  });

  describe("checkOfficeAuthorization()", () => {
    test("returns authorized for a real office user, including their authoritative branch", async () => {
      const result = await checkOfficeAuthorization(authedAsOfficeUser, authorizedUserId);
      expect(result).toEqual({
        status: "authorized",
        userId: authorizedUserId,
        fullName: "RLS Test Office User",
        role: "office",
        branch: "Mannheim",
      });
    });

    test("resolves a non-Mannheim office user's own assigned branch, not a default", async () => {
      const hannoverEmail = generateSyntheticOfficeEmail();
      const hannoverPassword = `Test-${Date.now()}-!Cc3`;
      const hannoverOffice = await ensureTestOfficeUser(serviceRoleClient, {
        email: hannoverEmail,
        password: hannoverPassword,
        fullName: "Hannover Test Office User",
        branch: "Hannover",
      });

      const anonForHannoverSignIn = createTestAnonClient();
      const { data: hannoverSession, error: hannoverSignInError } =
        await anonForHannoverSignIn.auth.signInWithPassword({
          email: hannoverEmail,
          password: hannoverPassword,
        });
      if (hannoverSignInError || !hannoverSession.session) {
        throw new Error(`Failed to sign in Hannover test office user: ${hannoverSignInError?.message}`);
      }
      const authedAsHannoverUser = createTestAnonClient();
      await authedAsHannoverUser.auth.setSession({
        access_token: hannoverSession.session.access_token,
        refresh_token: hannoverSession.session.refresh_token,
      });

      try {
        const result = await checkOfficeAuthorization(authedAsHannoverUser, hannoverOffice.userId);
        expect(result).toEqual({
          status: "authorized",
          userId: hannoverOffice.userId,
          fullName: "Hannover Test Office User",
          role: "office",
          branch: "Hannover",
        });
      } finally {
        await authedAsHannoverUser.auth.signOut();
        await deleteTestOfficeUser(serviceRoleClient, hannoverEmail);
      }
    });

    test("returns unauthorized for an authenticated user with no office_users row", async () => {
      const result = await checkOfficeAuthorization(authedAsUnauthorizedUser, unauthorizedUserId);
      expect(result).toEqual({ status: "unauthorized" });
    });

    test("throws (does not return 'unauthorized') on a genuine query failure", async () => {
      // .maybeSingle() only turns "no rows" into a non-error null result —
      // an invalid uuid literal is a real Postgres error (22P02), which
      // must never be reinterpreted as "not an office user".
      await expect(
        checkOfficeAuthorization(authedAsOfficeUser, "not-a-uuid"),
      ).rejects.toThrow("office_users lookup failed");
    });
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("office_users RLS/grants tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
