import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Branch } from "@/lib/data/branches";

// example.invalid is IANA-reserved (RFC 2606) — guaranteed to never
// route real mail, same convention as tests/helpers/test-data.ts's
// generateSyntheticApplicantEmail.
const SYNTHETIC_EMAIL_DOMAIN = "example.invalid";

export function generateSyntheticOfficeEmail(): string {
  return `office-test-${Date.now()}-${randomUUID()}@${SYNTHETIC_EMAIL_DOMAIN}`;
}

export type TestOfficeUser = {
  userId: string;
  email: string;
  password: string;
  fullName: string;
  branch: Branch;
};

async function findAuthUserByEmail(client: SupabaseClient, email: string) {
  // No server-side email filter is guaranteed available on
  // admin.listUsers() (confirmed by checking GoTrueAdminApi.js's
  // signature) — filtering client-side is fine given the local
  // throwaway stack has at most a handful of users.
  const { data, error } = await client.auth.admin.listUsers();
  if (error) {
    throw new Error(`Failed to list auth users while looking up a test office user: ${error.message}`);
  }
  return data.users.find((user) => user.email === email);
}

/**
 * Idempotent office-user fixture, keyed by email. Creates the Supabase
 * Auth user and its matching office_users row through the real Admin API
 * and a real insert — never a direct SQL manipulation of auth.users
 * (unsupported, bypasses GoTrue's own invariants). If the user already
 * exists (e.g. a prior local run against a DB that wasn't reset), its
 * password is reset so a stale password never breaks a fresh test run,
 * and the office_users row is upserted.
 */
export async function ensureTestOfficeUser(
  client: SupabaseClient, // service-role, from createTestServiceRoleClient()
  options: { email: string; password: string; fullName?: string; branch?: Branch },
): Promise<TestOfficeUser> {
  const fullName = options.fullName ?? "Test Office User";
  const branch = options.branch ?? "Mannheim";
  const existing = await findAuthUserByEmail(client, options.email);

  let userId: string;
  if (existing) {
    userId = existing.id;
    const { error: updateError } = await client.auth.admin.updateUserById(userId, {
      password: options.password,
    });
    if (updateError) {
      throw new Error(`Failed to reset test office user's password: ${updateError.message}`);
    }
  } else {
    const { data, error } = await client.auth.admin.createUser({
      email: options.email,
      password: options.password,
      email_confirm: true,
    });
    if (error || !data.user) {
      throw new Error(`Failed to create test office user: ${error?.message}`);
    }
    userId = data.user.id;
  }

  const { error: upsertError } = await client
    .from("office_users")
    .upsert({ id: userId, full_name: fullName, branch });
  if (upsertError) {
    throw new Error(`Failed to upsert test office_users row: ${upsertError.message}`);
  }

  return { userId, email: options.email, password: options.password, fullName, branch };
}

/**
 * Ticket T11 — resolves an already-existing office user's id from its
 * email via the real Admin API (same lookup findAuthUserByEmail already
 * uses internally), without ever hardcoding a UUID. Exists for E2E specs
 * that log in through the browser as a persistent, pre-provisioned
 * office account (TEST_OFFICE_EMAIL/TEST_OFFICE_PASSWORD) rather than
 * one created per-test by ensureTestOfficeUser, but still need that same
 * account's id server-side (e.g. to office-verify a document via a
 * direct RPC call as part of test setup, mirroring what the browser
 * session would do). Throws if no such user exists — a missing test
 * office account is a setup bug, not a condition to silently ignore.
 */
export async function resolveTestOfficeUserId(client: SupabaseClient, email: string): Promise<string> {
  const existing = await findAuthUserByEmail(client, email);
  if (!existing) {
    throw new Error(`resolveTestOfficeUserId: no auth user found for ${email} — is TEST_OFFICE_EMAIL provisioned in this database?`);
  }
  return existing.id;
}

/**
 * Deletes the Supabase Auth user created by ensureTestOfficeUser (its
 * office_users row cascades via ON DELETE CASCADE). No-op if the user
 * doesn't exist. Same lookup-by-email mechanism as ensureTestOfficeUser,
 * so setup and teardown never need to pass any id between processes.
 */
export async function deleteTestOfficeUser(client: SupabaseClient, email: string): Promise<void> {
  const existing = await findAuthUserByEmail(client, email);
  if (!existing) {
    return;
  }
  const { error } = await client.auth.admin.deleteUser(existing.id);
  if (error) {
    throw new Error(`Failed to delete test office user: ${error.message}`);
  }
}
