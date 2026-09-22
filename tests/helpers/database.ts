import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { Pool } from "pg";
import { assertSafeTestEnvironment } from "./environment";

// No client is constructed at module load — assertSafeTestEnvironment()
// runs fresh every time these factories are called, so importing this
// module has zero side effects and never itself requires test env vars
// to be present (only calling one of these functions does).

/**
 * Privileged (service-role) test client — bypasses RLS, exactly like
 * lib/supabase/admin.ts's real client does. Only ever points at the
 * dedicated TEST_SUPABASE_URL project; never the app's own project.
 *
 * Note: service_role has REFERENCES+SELECT only on applicants/
 * applicant_profiles/applicant_documents/applicant_document_requirements/
 * applicant_recovery_tokens (confirmed against the live local grants) —
 * it can read but cannot INSERT/UPDATE/DELETE those tables directly.
 * All mutation happens through the SECURITY DEFINER RPCs, which run as
 * their owner (postgres) regardless of the caller's own grants. Use
 * this client for RPC calls and reads; use createTestDatabasePool()
 * below for cleanup deletes, which the RPCs have no "delete an
 * applicant" endpoint for.
 */
export function createTestServiceRoleClient(): SupabaseClient {
  const { supabaseUrl, serviceRoleKey } = assertSafeTestEnvironment();
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Anonymous (RLS-subject) test client — for tests that need to verify
 * RLS/grants actually block something, as opposed to the service-role
 * client which bypasses RLS entirely.
 */
export function createTestAnonClient(): SupabaseClient {
  const { supabaseUrl, anonKey } = assertSafeTestEnvironment();
  return createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Privileged direct Postgres connection (via `pg`), used for test
 * cleanup and — as of Ticket T9.4's setApplicantWorkflowExportedForTest
 * below — exactly one narrow, explicitly-named exception to "every
 * fixture is created through a real RPC, exactly like the application
 * would." Connects as the local stack's `postgres` superuser/table-owner
 * role, which is the only role with DELETE on applicants (see the module
 * comment above) short of adding a production-accessible cleanup RPC,
 * which this project deliberately does not do.
 *
 * Requires TEST_DATABASE_URL — assertSafeTestEnvironment() already
 * guarantees it is a localhost/127.0.0.1 connection string when
 * present; this function additionally throws if it's absent entirely,
 * since silently skipping cleanup would leak synthetic rows.
 */
export function createTestDatabasePool(): Pool {
  const { databaseUrl } = assertSafeTestEnvironment();
  if (!databaseUrl) {
    throw new Error(
      "TEST_DATABASE_URL is not set — required for privileged test cleanup. " +
        "Populate it in .env.test.local from `supabase status`'s DB_URL.",
    );
  }
  return new Pool({ connectionString: databaseUrl });
}

/**
 * TEST ONLY. Directly writes applicant_office_workflow.status to
 * 'exported', bypassing every RPC. This exists solely because, as of
 * Ticket T9.4, 'exported' is reachable in the real application only
 * through a live Zvoove HTTP round-trip (zvoove_export_finalize_attempt,
 * on a T9.2 "success"/"already_current" outcome) — no test, integration
 * or E2E, may ever perform that round-trip merely to prepare fixture
 * state. This is a deliberate, narrow exception to
 * createTestDatabasePool's own "never for creating fixtures" rule above,
 * restricted to exactly this one status: every other workflow state
 * (missing_info_requested, supplied, export_ready) remains fully
 * reachable through the real office_transition_applicant_workflow RPC
 * and must keep being tested that way.
 *
 * Throws (never silently no-ops) if the update did not affect exactly
 * one row — a wrong/nonexistent applicantId is a test-setup bug, not a
 * condition to swallow. The error message never includes the raw
 * applicantId's surrounding context beyond the id itself (no name/email/
 * other PII passes through this helper's own signature to begin with).
 */
export async function setApplicantWorkflowExportedForTest(pool: Pool, applicantId: string): Promise<void> {
  const result = await pool.query(
    "update public.applicant_office_workflow set status = 'exported' where applicant_id = $1",
    [applicantId],
  );
  if (result.rowCount !== 1) {
    throw new Error(
      `setApplicantWorkflowExportedForTest: expected to update exactly one applicant_office_workflow row for applicant ${applicantId}, updated ${result.rowCount}`,
    );
  }
}

/**
 * TEST ONLY. Directly writes applicants.status to 'completed' or
 * 'archived', bypassing every RPC. A second, equally narrow exception to
 * "every fixture is created through a real RPC" — actually a stronger
 * case than setApplicantWorkflowExportedForTest above: 'completed' and
 * 'archived' are not merely hard to reach in a test, they are
 * confirmed unreachable through any RPC in this codebase at all (see
 * 20260814090000_office_applicant_review_workflow.sql's own audit
 * finding: "no RPC in this codebase has ever set applicants.status to
 * 'completed' or 'archived'"). Exists solely to prove the invitation-
 * lifecycle-eligibility migration's positive allowlist (status =
 * 'in_progress') genuinely excludes every other enum value, not just
 * the one ('submitted') reachable via submit_applicant_onboarding.
 *
 * Throws (never silently no-ops) if the update did not affect exactly
 * one row, for the same reason setApplicantWorkflowExportedForTest does.
 */
export async function setApplicantStatusForTest(
  pool: Pool,
  applicantId: string,
  status: "completed" | "archived",
): Promise<void> {
  const result = await pool.query("update public.applicants set status = $2 where id = $1", [applicantId, status]);
  if (result.rowCount !== 1) {
    throw new Error(
      `setApplicantStatusForTest: expected to update exactly one applicants row for applicant ${applicantId}, updated ${result.rowCount}`,
    );
  }
}
