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

  test("EU applicant: required_count=1 (infection_protection_instruction only — identity_document retired, Ticket P1)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(1);
    expect(completion.completed_required_count).toBe(0);
    expect(completion.is_complete).toBe(false);
  });

  test("non-EU, no permit dates: required_count=1 (infection_protection_instruction only)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, {
      residencePermitValidUntil: null,
      workPermitValidUntil: null,
    });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(1);
  });

  // UX refinement ticket, Change 3: residence_permit/work_permit are
  // always is_required=false (non-blocking) now, regardless of whether
  // permit dates are supplied — so required_count stays at 1 for a
  // non-EU applicant either way, unlike the old has_residence_permit/
  // has_work_permit-driven required_count=3 case this replaces.
  test("non-EU, both permit dates supplied: required_count is still 1 (permits are non-blocking)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, {
      residencePermitValidUntil: "2028-01-01",
      workPermitValidUntil: "2028-06-15",
    });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(1);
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

    // Same 1 required as any EU applicant — school_certificate is
    // optional and must not inflate required_count.
    const completion = await getCompletion(applicantId);
    expect(completion.required_count).toBe(1);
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
      .eq("document_type", "infection_protection_instruction");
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
      .eq("document_type", "infection_protection_instruction");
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
      .eq("document_type", "infection_protection_instruction");
    const requirementId = reqs![0].id;

    // infection_protection_instruction allows maxFiles=1 in the catalog;
    // raised to 2 for this requirement row only, to exercise two current
    // documents on one requirement.
    await dbPool.query("update public.applicant_document_requirements set max_files = 2 where id = $1", [requirementId]);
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
    // The requirement contributes exactly 1 to completed_required_count
    // despite having 2 uploaded documents.
    expect(completion.required_count).toBe(1);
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

  // Ticket P1 (identity_document) / Ticket 5.11.8 (apprenticeship_document):
  // historical retired rows keep is_required = true in the database and
  // are never re-seeded — they must never count, whatever their document
  // state.
  test.each(["identity_document", "apprenticeship_document"])(
    "a historical required %s row never counts toward required_count or completion",
    async (retiredType) => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
      await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
      const { rows } = await dbPool.query(
        `insert into public.applicant_document_requirements (applicant_id, document_type, is_required, max_files)
         values ($1, $2, true, 2) returning id`,
        [applicantId, retiredType],
      );

      let completion = await getCompletion(applicantId);
      expect(completion).toEqual({ required_count: 1, completed_required_count: 0, is_complete: false });

      // Even a verified historical document on it changes nothing.
      await dbPool.query(
        `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status)
         values ($1, $2, $3, 'applicants/historical/retired.pdf', 'retired.pdf', 'application/pdf', 100, 'verified')`,
        [applicantId, rows[0].id, retiredType],
      );
      completion = await getCompletion(applicantId);
      expect(completion).toEqual({ required_count: 1, completed_required_count: 0, is_complete: false });
    },
  );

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
