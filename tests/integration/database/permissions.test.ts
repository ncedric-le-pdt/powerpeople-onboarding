import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
} from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectPermissionDenied } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

// Every real business RPC in the live schema, with a minimal (mostly
// deliberately-invalid) argument set — these calls are only ever meant
// to reach the grant check, never actual business logic, so arguments
// just need to be shaped correctly for Postgres to accept the call
// before rejecting it on privilege.
const RPC_CALLS: Array<{ name: string; args: Record<string, unknown> }> = [
  {
    name: "create_applicant_session",
    args: { p_email: "x@example.invalid", p_phone: "+49", p_resume_token_hash: "x", p_resume_token_id: ZERO_UUID },
  },
  { name: "assert_applicant_in_progress", args: { p_applicant_id: ZERO_UUID } },
  {
    name: "update_personal_data",
    args: {
      p_applicant_id: ZERO_UUID, p_first_name: "x", p_last_name: "x", p_date_of_birth: "1990-01-01",
      p_place_of_birth: null, p_country_of_birth: null, p_nationality: "Deutschland", p_gender: null, p_marital_status: null,
      p_branch: "Mannheim",
    },
  },
  {
    name: "update_address",
    args: {
      p_applicant_id: ZERO_UUID, p_street: "x", p_house_number: "1", p_address_addition: null,
      p_postal_code: "10115", p_city: "Berlin", p_country: "Deutschland", p_contact_phone: "+49",
    },
  },
  {
    name: "update_employment",
    args: {
      p_applicant_id: ZERO_UUID, p_current_status: "employed", p_other_current_status: null,
      p_desired_start_date: null, p_has_secondary_employment: false, p_secondary_employment_type: null,
      p_secondary_employment_other: null, p_apprenticeship_company_name: null,
    },
  },
  {
    name: "update_bank_details",
    args: {
      p_applicant_id: ZERO_UUID, p_account_holder: "x", p_iban: "DE89370400440532013000", p_tax_id: null,
      p_social_security_number: null,
    },
  },
  {
    name: "update_additional_info",
    args: {
      p_applicant_id: ZERO_UUID, p_insurance_type: "gesetzlich", p_insurance_status: "self",
      p_provider_name: "x", p_residence_permit_valid_until: null, p_work_permit_valid_until: null,
    },
  },
  { name: "seed_applicant_document_requirements", args: { p_applicant_id: ZERO_UUID } },
  {
    name: "prepare_document_upload",
    args: {
      p_applicant_id: ZERO_UUID, p_requirement_id: ZERO_UUID, p_original_filename: "x.png",
      p_mime_type: "image/png", p_file_size: 1, p_replaced_document_id: null,
    },
  },
  { name: "confirm_document_upload", args: { p_applicant_id: ZERO_UUID, p_document_id: ZERO_UUID } },
  {
    name: "confirm_document_replacement",
    args: { p_applicant_id: ZERO_UUID, p_new_document_id: ZERO_UUID, p_replaced_document_id: ZERO_UUID },
  },
  { name: "supersede_document", args: { p_applicant_id: ZERO_UUID, p_document_id: ZERO_UUID } },
  { name: "get_document_completion", args: { p_applicant_id: ZERO_UUID } },
  { name: "complete_documents_step", args: { p_applicant_id: ZERO_UUID } },
  {
    name: "submit_applicant_onboarding",
    args: {
      p_applicant_id: ZERO_UUID, p_information_correct: true, p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false, p_privacy_notice_version: "x",
    },
  },
  {
    name: "create_applicant_recovery_token",
    args: { p_normalized_email: "x@example.invalid", p_token_hash: "x", p_expires_at: new Date(Date.now() + 60000).toISOString() },
  },
  {
    name: "consume_applicant_recovery_token",
    args: { p_token_hash: "x", p_new_resume_token_id: ZERO_UUID, p_new_resume_token_hash: "x" },
  },
  // office_list_applicants (Ticket 5.13.2A) has no required arguments —
  // every parameter defaults — so {} is a syntactically valid call. That's
  // fine here: this suite only proves anon/authenticated never reach past
  // the grant check (42501), not that the call would otherwise succeed.
  { name: "office_list_applicants", args: {} },
  // office_get_applicant_detail/office_get_applicant_documents (Ticket
  // 5.13.2C) — ZERO_UUID is deliberately invalid; these calls only need
  // to reach the grant check, never actual business logic.
  { name: "office_get_applicant_detail", args: { p_applicant_id: ZERO_UUID } },
  { name: "office_get_applicant_documents", args: { p_applicant_id: ZERO_UUID } },
  // office_verify_applicant_document/office_reject_applicant_document/
  // office_get_applicant_document_history (Ticket 5.13.3) — same
  // deliberately-invalid-argument convention as every other entry here.
  {
    name: "office_verify_applicant_document",
    args: { p_applicant_id: ZERO_UUID, p_document_id: ZERO_UUID, p_office_user_id: ZERO_UUID },
  },
  {
    name: "office_reject_applicant_document",
    args: { p_applicant_id: ZERO_UUID, p_document_id: ZERO_UUID, p_office_user_id: ZERO_UUID, p_rejection_reason: "x" },
  },
  { name: "office_get_applicant_document_history", args: { p_applicant_id: ZERO_UUID } },
  // office_transition_applicant_workflow/office_get_applicant_workflow/
  // office_get_applicant_workflow_history (Ticket 5.13.4) — same
  // deliberately-invalid-argument convention as every other entry here.
  {
    name: "office_transition_applicant_workflow",
    args: { p_applicant_id: ZERO_UUID, p_target_status: "missing_info_requested", p_office_user_id: ZERO_UUID },
  },
  { name: "office_get_applicant_workflow", args: { p_applicant_id: ZERO_UUID } },
  { name: "office_get_applicant_workflow_history", args: { p_applicant_id: ZERO_UUID } },
  // office_get_dashboard_summary (Ticket 5.13.5) has no arguments.
  { name: "office_get_dashboard_summary", args: {} },
  // office_record_applicant_export (Ticket 5.13.6) — same
  // deliberately-invalid-argument convention as every other entry here;
  // success-path/version-numbering coverage lives in office-export.test.ts.
  {
    name: "office_record_applicant_export",
    args: { p_applicant_id: ZERO_UUID, p_office_user_id: ZERO_UUID, p_generated_filename: "x.zip" },
  },
  // zvoove_* linkage RPCs (Ticket T1) — service-role-only infrastructure,
  // never reachable from a browser/applicant/office session. Same
  // deliberately-invalid-argument convention as every other entry here;
  // business-logic coverage lives in zvoove-links.test.ts.
  {
    name: "zvoove_create_link",
    args: {
      p_applicant_id: ZERO_UUID, p_personalnummer: "x", p_resource_type: "candidate",
      p_zvoove_resource_id: null, p_zvoove_office_id: 100,
    },
  },
  { name: "zvoove_get_link_by_personalnummer", args: { p_personalnummer: "x" } },
  { name: "zvoove_get_link_by_applicant", args: { p_applicant_id: ZERO_UUID } },
  {
    name: "zvoove_update_link_resource",
    args: { p_applicant_id: ZERO_UUID, p_resource_type: "candidate", p_zvoove_resource_id: null },
  },
  // zvoove_inbound_* checkpoint/candidate RPCs (Ticket T4) — service-
  // role-only infrastructure, never reachable from a browser/applicant/
  // office session. Same deliberately-invalid-argument convention as
  // every other entry here; business-logic coverage lives in
  // zvoove-inbound.test.ts.
  { name: "zvoove_inbound_activate_polling", args: { p_activated_at: "2026-01-01T00:00:00.000Z" } },
  { name: "zvoove_inbound_acquire_ingestion_lease", args: {} },
  { name: "zvoove_inbound_release_ingestion_lease", args: { p_token: ZERO_UUID } },
  {
    name: "zvoove_inbound_advance_checkpoint",
    args: { p_token: ZERO_UUID, p_new_to: "2026-01-01T00:00:00.000Z" },
  },
  {
    name: "zvoove_inbound_discover_candidate",
    args: { p_ingestion_claim_token: ZERO_UUID, p_zvoove_resource_id: "x" },
  },
  { name: "zvoove_inbound_claim_candidate", args: { p_id: ZERO_UUID } },
  {
    name: "zvoove_inbound_finalize_candidate",
    args: { p_id: ZERO_UUID, p_claim_token: ZERO_UUID, p_status: "processing_failed", p_zvoove_office_id: null, p_error_code: null },
  },
  { name: "zvoove_inbound_requeue_blocked", args: { p_from_status: "office_unmapped" } },
  { name: "zvoove_inbound_ingestion_lease_staleness_threshold", args: {} },
  { name: "zvoove_inbound_candidate_claim_staleness_threshold", args: {} },
  // zvoove_inbound_import_candidate (Ticket T5) — service-role-only
  // infrastructure, never reachable from a browser/applicant/office
  // session. Same deliberately-invalid-argument convention as every
  // other entry here; business-logic coverage lives in
  // zvoove-inbound-import.test.ts.
  {
    name: "zvoove_inbound_import_candidate",
    args: {
      p_inbound_candidate_id: ZERO_UUID, p_claim_token: ZERO_UUID, p_personalnummer: "x",
      p_zvoove_resource_id: "x", p_zvoove_office_id: 100, p_first_name: "x", p_last_name: "x",
      p_email: "x@example.invalid", p_phone: "+49", p_resume_token_hash: "x",
    },
  },
  // Bounded candidate-detail 404 handling (Ticket T8B Part 1) —
  // service-role-only infrastructure, never reachable from a browser/
  // applicant/office session. Same deliberately-invalid-argument
  // convention as every other entry here; business-logic coverage
  // lives in zvoove-inbound.test.ts.
  { name: "zvoove_inbound_candidate_not_found_count_threshold", args: {} },
  { name: "zvoove_inbound_candidate_not_found_elapsed_threshold", args: {} },
  { name: "zvoove_inbound_finalize_candidate_not_found", args: { p_id: ZERO_UUID, p_claim_token: ZERO_UUID } },
  { name: "zvoove_inbound_reset_candidate_not_found_streak", args: { p_id: ZERO_UUID, p_claim_token: ZERO_UUID } },
  { name: "zvoove_inbound_requeue_candidate_not_found", args: { p_id: ZERO_UUID } },
  // applicant_invitations/applicant_invitation_attempts RPCs (Ticket T6)
  // — service-role-only infrastructure, never reachable from a browser/
  // applicant/office session. Same deliberately-invalid-argument
  // convention as every other entry here; business-logic coverage lives
  // in zvoove-invitations.test.ts.
  { name: "zvoove_invitation_reconcile", args: {} },
  { name: "claim_zvoove_invitation", args: { p_id: ZERO_UUID } },
  { name: "zvoove_invitation_recipient", args: { p_invitation_id: ZERO_UUID, p_claim_token: ZERO_UUID } },
  {
    name: "create_zvoove_invitation_attempt",
    args: { p_invitation_id: ZERO_UUID, p_claim_token: ZERO_UUID, p_token_hash: "x", p_expires_at: new Date(Date.now() + 60000).toISOString() },
  },
  {
    name: "verify_zvoove_invitation_attempt_ownership",
    args: { p_invitation_id: ZERO_UUID, p_claim_token: ZERO_UUID, p_attempt_id: ZERO_UUID },
  },
  {
    name: "finalize_zvoove_invitation_attempt",
    args: { p_attempt_id: ZERO_UUID, p_claim_token: ZERO_UUID, p_status: "failed", p_error_code: null },
  },
  {
    name: "finalize_zvoove_invitation_blocked",
    args: { p_invitation_id: ZERO_UUID, p_claim_token: ZERO_UUID, p_error_code: "x" },
  },
  { name: "requeue_blocked_zvoove_invitation", args: { p_invitation_id: ZERO_UUID } },
  { name: "zvoove_invitation_claim_staleness_threshold", args: {} },
  { name: "zvoove_invitation_failed_backoff_threshold", args: {} },
];

const BUSINESS_TABLES = [
  "applicants",
  "applicant_profiles",
  "applicant_document_requirements",
  "applicant_documents",
  "applicant_recovery_tokens",
  "zvoove_links",
  "zvoove_inbound_checkpoint",
  "zvoove_inbound_candidates",
  "applicant_invitations",
  "applicant_invitation_attempts",
];

describe.skipIf(!hasIsolatedTestEnvironment)("grants and RLS — anon", () => {
  const anon = () => createTestAnonClient();

  test.each(RPC_CALLS.map((c) => c.name))("anon cannot execute %s", async (name) => {
    const call = RPC_CALLS.find((c) => c.name === name)!;
    const result = await anon().rpc(call.name, call.args);
    expectPermissionDenied(result);
  });

  test.each(BUSINESS_TABLES)("anon cannot SELECT from %s", async (table) => {
    const { error } = await anon().from(table).select("*").limit(1);
    expect(error).not.toBeNull();
  });

  test.each(BUSINESS_TABLES)("anon cannot INSERT into %s", async (table) => {
    const { error } = await anon().from(table).insert({});
    expect(error).not.toBeNull();
  });

  test.each(BUSINESS_TABLES)("anon cannot UPDATE %s", async (table) => {
    const { error } = await anon().from(table).update({}).eq("id", ZERO_UUID);
    expect(error).not.toBeNull();
  });

  test.each(BUSINESS_TABLES)("anon cannot DELETE from %s", async (table) => {
    const { error } = await anon().from(table).delete().eq("id", ZERO_UUID);
    expect(error).not.toBeNull();
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)("grants and RLS — authenticated (real signed-in test user)", () => {
  let authedClient: SupabaseClient;
  let anonForSignup: SupabaseClient;

  let serviceRoleClient: SupabaseClient;
  let testUserId: string | undefined;

  beforeAll(async () => {
    // Public self-signup is disabled (Ticket 5.13.1, supabase/config.toml
    // enable_signup=false) — the only way to obtain a genuine
    // `authenticated`-role JWT locally is now the Admin API (which
    // enable_signup does not gate) followed by an ordinary
    // signInWithPassword, exactly like tests/helpers/office-fixtures.ts's
    // office-user fixture does. This user has nothing to do with the
    // applicant tables; it exists purely to prove the `authenticated`
    // role, same as any real signed-in staff/office account would be,
    // has zero grants on any of them.
    serviceRoleClient = createTestServiceRoleClient();
    const email = `authtest-${randomUUID()}@example.invalid`;
    const password = `Test-${randomUUID()}!`;
    const { data: created, error: createError } = await serviceRoleClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (createError || !created.user) {
      throw new Error(`Failed to create local test user for authenticated-role tests: ${createError?.message}`);
    }
    testUserId = created.user.id;

    anonForSignup = createTestAnonClient();
    const { data: signedIn, error: signInError } = await anonForSignup.auth.signInWithPassword({
      email,
      password,
    });
    if (signInError || !signedIn.session) {
      throw new Error(`Failed to sign in local test user for authenticated-role tests: ${signInError?.message}`);
    }
    authedClient = createTestAnonClient();
    await authedClient.auth.setSession({
      access_token: signedIn.session.access_token,
      refresh_token: signedIn.session.refresh_token,
    });
  });

  afterAll(async () => {
    await authedClient?.auth.signOut();
    if (testUserId) {
      await serviceRoleClient.auth.admin.deleteUser(testUserId);
    }
  });

  test.each(RPC_CALLS.map((c) => c.name))("authenticated cannot execute %s", async (name) => {
    const call = RPC_CALLS.find((c) => c.name === name)!;
    const result = await authedClient.rpc(call.name, call.args);
    expectPermissionDenied(result);
  });

  test.each(BUSINESS_TABLES)("authenticated cannot SELECT from %s", async (table) => {
    const { error } = await authedClient.from(table).select("*").limit(1);
    expect(error).not.toBeNull();
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)("grants and RLS — service_role", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  test("service_role can execute the RPCs it's meant to (create_applicant_session)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expect(applicantId).toBeTruthy();
  });

  test("service_role can execute office_list_applicants (business-logic coverage lives in office-applicants.test.ts)", async () => {
    const { error } = await client.rpc("office_list_applicants", {
      p_page: 1,
      p_page_size: 1,
      p_office_branch: "Mannheim",
    });
    expect(error).toBeNull();
  });

  test("service_role can execute office_get_applicant_detail and office_get_applicant_documents (business-logic coverage lives in office-applicant-detail.test.ts)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    // Both RPCs' existence check requires applicant_profiles.branch to
    // match p_office_branch — a bare createSyntheticApplicant leaves it
    // null, so it must be set first.
    await saveValidPersonalData(client, applicantId);

    const detailResult = await client.rpc("office_get_applicant_detail", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    expect(detailResult.error).toBeNull();

    const documentsResult = await client.rpc("office_get_applicant_documents", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    expect(documentsResult.error).toBeNull();
  });

  test("service_role can execute office_get_applicant_document_history (verify/reject business-logic coverage lives in office-document-review.test.ts)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId);

    const historyResult = await client.rpc("office_get_applicant_document_history", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    expect(historyResult.error).toBeNull();
  });

  test("service_role can execute office_get_applicant_workflow and office_get_applicant_workflow_history (transition business-logic coverage lives in office-applicant-workflow.test.ts)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId);

    const workflowResult = await client.rpc("office_get_applicant_workflow", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    expect(workflowResult.error).toBeNull();

    const historyResult = await client.rpc("office_get_applicant_workflow_history", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    expect(historyResult.error).toBeNull();
  });

  test("service_role can execute office_get_dashboard_summary (business-logic coverage lives in office-dashboard.test.ts)", async () => {
    const { error } = await client.rpc("office_get_dashboard_summary", { p_office_branch: "Mannheim" });
    expect(error).toBeNull();
  });

  test("service_role can only SELECT granted columns — token_hash is not among them", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const { hashResumeToken, generateResumeToken } = await import("@/lib/applicants/tokens");
    await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: email.toLowerCase(),
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: new Date(Date.now() + 60000).toISOString(),
    });

    // Explicitly selecting token_hash must fail — it's REFERENCES-only
    // for service_role, never SELECT (confirmed against live grants).
    const { error } = await client.from("applicant_recovery_tokens").select("token_hash").eq("applicant_id", applicantId);
    expect(error).not.toBeNull();

    // The allowed columns still work fine.
    const { error: allowedError } = await client
      .from("applicant_recovery_tokens")
      .select("id, applicant_id, expires_at, consumed_at")
      .eq("applicant_id", applicantId);
    expect(allowedError).toBeNull();
  });

  test("service_role cannot DELETE applicants directly — writes require the RPC layer", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const { error } = await client.from("applicants").delete().eq("id", applicantId);
    expect(error).not.toBeNull();
    expect(error?.code).toBe("42501");
  });

  // Ticket P1-A2 recreated both functions (drop + create). Checked
  // directly in the catalog, not just via PostgREST, so a recreated
  // function can never silently pick up EXECUTE for anon/authenticated
  // from database default privileges, or lose SECURITY DEFINER / the
  // empty search_path.
  test.each([
    "public.update_bank_details(uuid, text, text, text, text)",
    "public.office_get_applicant_detail(uuid, public.branch_enum)",
  ])("recreated function %s: service_role-only EXECUTE, SECURITY DEFINER, empty search_path", async (signature) => {
    const { rows } = await dbPool.query(
      `select
         has_function_privilege('anon', $1::regprocedure, 'EXECUTE') as anon_can_execute,
         has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') as authenticated_can_execute,
         has_function_privilege('service_role', $1::regprocedure, 'EXECUTE') as service_role_can_execute,
         p.prosecdef as security_definer,
         p.proconfig as config,
         exists (
           select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
           where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
         ) as public_can_execute
       from pg_proc p
       where p.oid = $1::regprocedure`,
      [signature],
    );
    expect(rows).toEqual([
      {
        anon_can_execute: false,
        authenticated_can_execute: false,
        service_role_can_execute: true,
        security_definer: true,
        config: ['search_path=""'],
        public_can_execute: false,
      },
    ]);
  });

  test("service_role has column-level SELECT on applicant_profiles.social_security_number (Ticket P1-A2)", async () => {
    // Same explicit column-grant model as tax_id (20260731110527_bank_tax_id_access.sql):
    // loadBankDetailsDraft reads this column directly as service_role.
    const { rows } = await dbPool.query(
      `select has_column_privilege('service_role', 'public.applicant_profiles', 'social_security_number', 'SELECT') as can_select`,
    );
    expect(rows[0].can_select).toBe(true);
  });

  test("the previous 4-argument update_bank_details no longer exists (Ticket P1-A2)", async () => {
    const { rows } = await dbPool.query(
      `select to_regprocedure('public.update_bank_details(uuid, text, text, text)') as old_signature`,
    );
    expect(rows[0].old_signature).toBeNull();
  });

  test("no public (unauthenticated Postgres role) execution leakage on any business RPC", async () => {
    const { rows } = await dbPool.query(
      `select routine_name from information_schema.routine_privileges
       where routine_schema = 'public' and grantee = 'PUBLIC' and routine_name != 'set_updated_at'`,
    );
    expect(rows).toHaveLength(0);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("permissions/RLS tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
