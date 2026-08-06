import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("update_personal_data", () => {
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

  async function freshApplicant() {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  test("accepts a valid EU nationality and derives is_eu_citizen=true", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));

    const { data } = await client
      .from("applicant_profiles")
      .select("is_eu_citizen")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.is_eu_citizen).toBe(true);
  });

  test("accepts a valid non-EU nationality and derives is_eu_citizen=false", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" }));

    const { data } = await client
      .from("applicant_profiles")
      .select("is_eu_citizen")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.is_eu_citizen).toBe(false);
  });

  test.each([
    ["Schweiz", false],
    ["Norwegen", false],
    ["Island", false],
    ["Liechtenstein", false],
    ["Vereinigtes Königreich", false],
  ])("EEA/Switzerland-adjacent %s derives is_eu_citizen=%s", async (nationality, expected) => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: nationality as string }));
    const { data } = await client
      .from("applicant_profiles")
      .select("is_eu_citizen")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.is_eu_citizen).toBe(expected);
  });

  test("nationality is mandatory — empty string is rejected", async () => {
    const applicantId = await freshApplicant();
    const result = await saveValidPersonalData(client, applicantId, { nationality: "" });
    expectRpcError(result, "P0004");
  });

  test("unknown nationality is rejected", async () => {
    const applicantId = await freshApplicant();
    const result = await saveValidPersonalData(client, applicantId, { nationality: "Not A Real Country" });
    expectRpcError(result, "P0004");
  });

  test("EU save clears any previously stored permit fields", async () => {
    const applicantId = await freshApplicant();
    // First save as non-EU with permits set...
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" }));
    expectRpcSuccess(
      await client.rpc("update_additional_info", {
        p_applicant_id: applicantId,
        p_insurance_type: "gesetzlich",
        p_insurance_status: "self",
        p_provider_name: "AOK",
        p_has_residence_permit: true,
        p_has_work_permit: true,
        p_permit_valid_until: "2027-01-01",
      }),
    );
    // ...then switch nationality to EU.
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));

    const { data } = await client
      .from("applicant_profiles")
      .select("has_residence_permit, has_work_permit, permit_valid_until")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.has_residence_permit).toBeNull();
    expect(data?.has_work_permit).toBeNull();
    expect(data?.permit_valid_until).toBeNull();
  });

  test("non-EU save preserves existing permit fields unchanged", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" }));
    expectRpcSuccess(
      await client.rpc("update_additional_info", {
        p_applicant_id: applicantId,
        p_insurance_type: "gesetzlich",
        p_insurance_status: "self",
        p_provider_name: "AOK",
        p_has_residence_permit: true,
        p_has_work_permit: false,
        p_permit_valid_until: "2027-06-01",
      }),
    );

    // Re-saving personal data (still non-EU) must not touch the permit
    // columns at all — update_personal_data's own CASE only forces
    // them null for EU, otherwise leaves the column expression as
    // itself (untouched).
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun", firstName: "Changed" }));

    const { data } = await client
      .from("applicant_profiles")
      .select("has_residence_permit, has_work_permit, permit_valid_until")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.has_residence_permit).toBe(true);
    expect(data?.has_work_permit).toBe(false);
    expect(data?.permit_valid_until).toBe("2027-06-01");
  });

  test("current_step advances monotonically to at least 2 and never decreases", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidPersonalData(client, applicantId));

    let { data } = await client.from("applicants").select("current_step").eq("id", applicantId).single();
    expect(data?.current_step).toBe(2);

    // Advance further via a later step, then re-save Personal Data —
    // current_step must not regress back down to 2.
    await client.rpc("update_address", {
      p_applicant_id: applicantId,
      p_street: "Teststraße",
      p_house_number: "1",
      p_address_addition: null,
      p_postal_code: "10115",
      p_city: "Berlin",
      p_country: "Deutschland",
      p_contact_phone: "+49 151 00000000",
    });
    await saveValidPersonalData(client, applicantId, { firstName: "Second Save" });

    ({ data } = await client.from("applicants").select("current_step").eq("id", applicantId).single());
    expect(data?.current_step).toBe(3);
  });

  test("last_activity_at changes on save", async () => {
    const applicantId = await freshApplicant();
    const { rows: before } = await dbPool.query(
      "select last_activity_at from public.applicants where id = $1",
      [applicantId],
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expectRpcSuccess(await saveValidPersonalData(client, applicantId));
    const { rows: after } = await dbPool.query(
      "select last_activity_at from public.applicants where id = $1",
      [applicantId],
    );
    expect(new Date(after[0].last_activity_at).getTime()).toBeGreaterThan(
      new Date(before[0].last_activity_at).getTime(),
    );
  });

  test("missing applicant returns P0002", async () => {
    const result = await saveValidPersonalData(client, "00000000-0000-0000-0000-000000000000");
    expectRpcError(result, "P0002");
  });

  test("submitted applicant is rejected with the edit-lock error (P0003)", async () => {
    const applicantId = await freshApplicant();
    // Fill out everything so submit_applicant_onboarding can succeed.
    await completeEuApplicantProfile(client, applicantId);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_required_consent_given: true,
        p_privacy_notice_version: "test-v1",
      }),
    );

    const result = await saveValidPersonalData(client, applicantId, { firstName: "Should Not Save" });
    expectRpcError(result, "P0003");
  });

  test("anon cannot execute update_personal_data", async () => {
    const applicantId = await freshApplicant();
    const anon = createTestAnonClient();
    const result = await saveValidPersonalData(anon, applicantId);
    expectPermissionDenied(result);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("personal-data RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
