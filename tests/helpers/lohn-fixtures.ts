import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Branch } from "@/lib/data/branches";

// example.invalid is IANA-reserved (RFC 2606): never routes real mail.
export function generateSyntheticLohnEmail(): string {
  return `lohn-test-${Date.now()}-${randomUUID()}@example.invalid`;
}

export type TestLohnUser = {
  userId: string;
  email: string;
  password: string;
  fullName: string;
  branch: Branch;
};

async function findAuthUserByEmail(client: SupabaseClient, email: string) {
  const { data, error } = await client.auth.admin.listUsers();
  if (error) {
    throw new Error(`Failed to list auth users while looking up a test lohn user: ${error.message}`);
  }
  return data.users.find((user) => user.email === email);
}

/**
 * Idempotent Lohn-user fixture, keyed by email: a real Supabase Auth user
 * (Admin API) plus its lohn_users row. Deliberately never creates an
 * office_users row — a Lohn user must not be an Office user.
 */
export async function ensureTestLohnUser(
  client: SupabaseClient, // service-role
  options: { email: string; password: string; fullName?: string; branch?: Branch },
): Promise<TestLohnUser> {
  const fullName = options.fullName ?? "Test Lohn User";
  const branch = options.branch ?? "Mannheim";
  const existing = await findAuthUserByEmail(client, options.email);

  let userId: string;
  if (existing) {
    userId = existing.id;
    const { error } = await client.auth.admin.updateUserById(userId, { password: options.password });
    if (error) {
      throw new Error(`Failed to reset test lohn user's password: ${error.message}`);
    }
  } else {
    const { data, error } = await client.auth.admin.createUser({
      email: options.email,
      password: options.password,
      email_confirm: true,
    });
    if (error || !data.user) {
      throw new Error(`Failed to create test lohn user: ${error?.message}`);
    }
    userId = data.user.id;
  }

  const { error: upsertError } = await client.from("lohn_users").upsert({ id: userId, full_name: fullName, branch });
  if (upsertError) {
    throw new Error(`Failed to upsert test lohn_users row: ${upsertError.message}`);
  }

  return { userId, email: options.email, password: options.password, fullName, branch };
}

export async function deleteTestLohnUser(client: SupabaseClient, email: string): Promise<void> {
  const existing = await findAuthUserByEmail(client, email);
  if (!existing) return;
  const { error } = await client.auth.admin.deleteUser(existing.id);
  if (error) {
    throw new Error(`Failed to delete test lohn user: ${error.message}`);
  }
}

/**
 * A submitted applicant whose Office-verified documents (infection
 * protection + residence permit) were exported to a linked Zvoove
 * candidate, built entirely through the production RPCs: the export
 * claim, per-document success evidence and finalize are exactly what the
 * real export writes — only the HTTP round trip to Zvoove is absent.
 * The workflow ends in 'exported', i.e. a Lohn work item.
 *
 * `options.eu` builds an EU applicant (German nationality, no permit
 * dates) instead: it has no residence permit document, so only the
 * infection protection document is uploaded and exported.
 */
export async function createExportedApplicantForTest(
  client: SupabaseClient,
  tracker: import("./test-data").TestApplicantTracker,
  officeUserId: string,
  /**
   * `branch` and `zvooveOfficeId` default to Mannheim and the seeded office
   * 100. Another branch needs an office the caller has mapped to it, an
   * Office user of that branch, and `eu: true`.
   */
  options: { eu?: boolean; branch?: Branch; zvooveOfficeId?: number } = {},
): Promise<{
  applicantId: string;
  firstName: string;
  documents: Record<string, string>;
  requirementIds: Record<string, string>;
}> {
  const fixtures = await import("./applicant-fixtures");
  const { expectRpcSuccess } = await import("./rpc");

  const branch = options.branch ?? "Mannheim";
  const zvooveOfficeId = options.zvooveOfficeId ?? 100;
  if (branch !== "Mannheim" && !options.eu) {
    throw new Error("createExportedApplicantForTest: a branch other than Mannheim needs eu: true");
  }

  const { applicantId } = await fixtures.createSyntheticApplicant(client);
  tracker.track(applicantId);
  if (options.eu) {
    await fixtures.completeEuApplicantProfile(client, applicantId, { employmentV2: true });
  } else {
    await fixtures.completeNonEuApplicantProfile(
      client,
      applicantId,
      { residencePermitValidUntil: "2030-01-01", workPermitValidUntil: "2030-01-01" },
      { employmentV2: true },
    );
  }

  if (branch !== "Mannheim") {
    expectRpcSuccess(await fixtures.saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch }));
  }

  const uploaded = await fixtures.uploadRequiredDocumentsForTest(client, applicantId, tracker);
  if (!options.eu) {
    uploaded.push({
      documentId: await fixtures.uploadDocumentOfTypeForTest(client, applicantId, "residence_permit", tracker),
      documentType: "residence_permit",
    });
  }
  await fixtures.officeVerifyDocumentsForTest(client, applicantId, uploaded.map((d) => d.documentId), officeUserId, branch);

  expectRpcSuccess(
    await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: true,
      p_privacy_notice_version: "v1",
    }),
  );
  expectRpcSuccess(
    await client.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: "export_ready",
      p_office_user_id: officeUserId,
      p_office_branch: branch,
    }),
  );
  expectRpcSuccess(
    await client.rpc("zvoove_create_link", {
      p_applicant_id: applicantId,
      p_personalnummer: `${Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)}`,
      p_resource_type: "candidate",
      p_zvoove_resource_id: "300000001",
      p_zvoove_office_id: zvooveOfficeId,
    }),
  );

  const claim = expectRpcSuccess(
    await client.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: branch,
      p_office_user_id: officeUserId,
    }),
  ) as Array<{ export_claim_token: string }>;
  const token = claim[0].export_claim_token;

  const documents: Record<string, string> = {};
  for (const d of uploaded) documents[d.documentType] = d.documentId;
  const exportedTypes = options.eu
    ? ["infection_protection_instruction"]
    : ["infection_protection_instruction", "residence_permit"];
  for (const type of exportedTypes) {
    expectRpcSuccess(
      await client.rpc("zvoove_export_record_document_result", {
        p_claim_token: token,
        p_applicant_id: applicantId,
        p_applicant_document_id: documents[type],
        p_sha256_checksum: "a".repeat(64),
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
        p_document_route: type === "residence_permit" ? "AE" : "GB",
        p_status: "success",
        p_error_code: null,
        p_error_http_status: null,
        p_zvoove_kontakt_id: 9,
        p_zvoove_contact_id: Math.floor(Math.random() * 1_000_000),
        p_zvoove_contact_db_id: 0,
      }),
    );
  }
  expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));

  const { data: reqs } = await client
    .from("applicant_document_requirements")
    .select("id, document_type")
    .eq("applicant_id", applicantId);
  const requirementIds: Record<string, string> = {};
  for (const r of reqs ?? []) requirementIds[r.document_type as string] = r.id as string;

  const { data: profile } = await client.from("applicant_profiles").select("first_name").eq("applicant_id", applicantId).single();

  return { applicantId, firstName: (profile?.first_name as string) ?? "", documents, requirementIds };
}

// ---------------------------------------------------------------------------------------------------------------
// Lohn-based automatic archive (20261206090000_lohn_nachreichung_offen_and_archive_rule.sql): only applicants Lohn has
// completed ("Erledigt") are due. Archive tests that measure the qualifying-activity clock make their applicants
// "completed long ago" so that clock stays the deciding one.
// ---------------------------------------------------------------------------------------------------------------
type QueryablePool = { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

/** Moves the rule's effective date far into the past; returns the previous value to restore in afterAll. */
export async function openLohnArchiveRuleWindow(pool: QueryablePool): Promise<string> {
  const previous = (await pool.query("select value from public.applicant_lifecycle_settings where key = 'lohn_archive_rule_effective_at'")).rows[0].value as string;
  await setLohnArchiveRuleEffectiveAt(pool, "2000-01-01T00:00:00Z");
  return previous;
}

export async function setLohnArchiveRuleEffectiveAt(pool: QueryablePool, value: string): Promise<void> {
  await pool.query("update public.applicant_lifecycle_settings set value = $1 where key = 'lohn_archive_rule_effective_at'", [value]);
}

/**
 * Makes an applicant a Lohn "Erledigt" one: workflow 'exported' and an old Lohn completion. With waiveRequirements all
 * of its document requirements are waived BEFORE that completion (a waiver after it would restart the five-day clock).
 */
export async function markLohnCompleted(
  pool: QueryablePool,
  applicantId: string,
  options: { waiveRequirements?: boolean; completedDaysAgo?: number; branch?: string } = {},
): Promise<void> {
  // Default: 1990, i.e. before every clock a test sets (some use fixed dates back to 2000), so it never decides.
  const completedAt = options.completedDaysAgo === undefined ? new Date("1990-01-01T00:00:00Z") : new Date(Date.now() - options.completedDaysAgo * 24 * 3600 * 1000);
  if (options.waiveRequirements !== false) {
    await pool.query(
      `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id, waived_at)
       select r.id, r.applicant_id, $2::timestamptz from public.applicant_document_requirements r where r.applicant_id = $1
       on conflict do nothing`,
      [applicantId, new Date(completedAt.getTime() - 24 * 3600 * 1000).toISOString()],
    );
  }
  await pool.query(
    `insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported')
     on conflict (applicant_id) do update set status = 'exported'`,
    [applicantId],
  );
  const completion = await pool.query(
    `insert into public.lohn_review_completions (applicant_id, branch, completed_at)
     values ($1, coalesce($3::public.branch_enum, (select branch from public.applicant_profiles where applicant_id = $1)), $2) returning id`,
    [applicantId, completedAt.toISOString(), options.branch ?? null],
  );
  // Documents that were exported to Zvoove are acknowledged by that completion (otherwise they would await Lohn review).
  await pool.query(
    `insert into public.lohn_acknowledged_documents (applicant_document_id, applicant_id, completion_id, acknowledged_at)
     select d.id, d.applicant_id, $2, $3::timestamptz from public.applicant_documents d
      where d.applicant_id = $1 and exists (select 1 from public.applicant_zvoove_document_exports de where de.applicant_document_id = d.id)
     on conflict do nothing`,
    [applicantId, completion.rows[0].id, completedAt.toISOString()],
  );
}
