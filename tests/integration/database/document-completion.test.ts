import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Completion = { required_count: number; completed_required_count: number; is_complete: boolean };

describe.skipIf(!hasIsolatedTestEnvironment)("get_document_completion", () => {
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

  async function getCompletion(applicantId: string): Promise<Completion> {
    const { data, error } = await client.rpc("get_document_completion", { p_applicant_id: applicantId });
    expect(error).toBeNull();
    return (data as Completion[])[0];
  }

  test("EU applicant: required_count=2 (identity_document + infection_protection_instruction)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(2);
    expect(completion.completed_required_count).toBe(0);
    expect(completion.is_complete).toBe(false);
  });

  test("non-EU, no permits: required_count=1 (infection_protection_instruction only)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: false, hasWorkPermit: false });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(1);
  });

  test("non-EU, both permits: required_count=3", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: true, hasWorkPermit: true });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(3);
  });

  test("optional school/university certificates are excluded from required_count", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("update_employment", {
      p_applicant_id: applicantId,
      p_current_status: "school_student",
      p_other_current_status: null,
      p_desired_start_date: null,
      p_has_secondary_employment: false,
      p_secondary_employment_type: null,
      p_secondary_employment_other: null,
      p_apprenticeship_company_name: null,
    });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    // Same 2 required as any EU applicant — school_certificate is
    // optional and must not inflate required_count.
    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(2);
  });

  test("document status counting: pending_upload doesn't count, uploaded does", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id, document_type")
      .eq("applicant_id", applicantId)
      .eq("document_type", "identity_document");
    const requirementId = reqs![0].id;

    const prepResult = await client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: "passport.png",
      p_mime_type: "image/png",
      p_file_size: 1234,
      p_replaced_document_id: null,
    });
    const { document_id: documentId } = expectRpcSuccess(prepResult)[0] as { document_id: string };

    let completion = await getCompletion(applicantId);
    expect(completion.completed_required_count).toBe(0); // pending_upload doesn't count

    await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: documentId });
    completion = await getCompletion(applicantId);
    expect(completion.completed_required_count).toBe(1); // uploaded counts
  });

  test("verified status counts, rejected and superseded do not", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "identity_document");
    const requirementId = reqs![0].id;

    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "id.png",
        p_mime_type: "image/png",
        p_file_size: 999,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string };
    await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });
    await dbPool.query("update public.applicant_documents set status = 'verified' where id = $1", [
      prep.document_id,
    ]);

    let completion = await getCompletion(applicantId);
    expect(completion.completed_required_count).toBe(1);

    await dbPool.query("update public.applicant_documents set status = 'rejected' where id = $1", [
      prep.document_id,
    ]);
    completion = await getCompletion(applicantId);
    expect(completion.completed_required_count).toBe(0);

    await dbPool.query("update public.applicant_documents set status = 'superseded' where id = $1", [
      prep.document_id,
    ]);
    completion = await getCompletion(applicantId);
    expect(completion.completed_required_count).toBe(0);
  });

  test("multiple documents for one requirement count the requirement only once", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "identity_document");
    const requirementId = reqs![0].id;

    // identity_document allows maxFiles=2 — upload both.
    for (let i = 0; i < 2; i++) {
      const prep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: `id-${i}.png`,
          p_mime_type: "image/png",
          p_file_size: 999,
          p_replaced_document_id: null,
        }),
      )[0] as { document_id: string };
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });
    }

    const completion = await getCompletion(applicantId);
    // required_count is 2 (identity_document + infection...), and
    // identity_document contributes exactly 1 to completed_required_count
    // despite having 2 uploaded documents.
    expect(completion.required_count).toBe(2);
    expect(completion.completed_required_count).toBe(1);
  });

  test("no required documents (degenerate profile with no profile row read) behaves gracefully", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    // No personal data saved — profile exists (created atomically) but
    // is_eu_citizen/current_status are all null, and no requirements
    // have ever been seeded.
    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(0);
    expect(completion.completed_required_count).toBe(0);
    expect(completion.is_complete).toBe(true); // vacuously true
  });

  test("historical inapplicable permit rows are excluded after nationality/permit changes", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: true, hasWorkPermit: true });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    let completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(3);

    // Now applicant no longer has a residence permit.
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: false, hasWorkPermit: true });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    completion = await getCompletion(applicantId);
    // residence_permit's historical row must no longer count.
    expect(completion.required_count).toBe(2);
  });

  test("missing applicant returns P0002", async () => {
    const result = await client.rpc("get_document_completion", {
      p_applicant_id: "00000000-0000-0000-0000-000000000000",
    });
    expectRpcError(result, "P0002");
  });

  test("anon cannot execute get_document_completion", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const anon = createTestAnonClient();
    const result = await anon.rpc("get_document_completion", { p_applicant_id: applicantId });
    expectPermissionDenied(result);
  });

  test("function is read-only — calling it repeatedly never changes required_count", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const first = await getCompletion(applicantId);
    const second = await getCompletion(applicantId);
    const third = await getCompletion(applicantId);
    expect([first, second, third].every((c) => c.required_count === first.required_count)).toBe(true);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("document-completion RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
