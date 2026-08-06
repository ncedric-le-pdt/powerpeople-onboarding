import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("update_additional_info", () => {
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

  async function freshEuApplicant() {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    return applicantId;
  }

  async function freshNonEuApplicant() {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" }));
    return applicantId;
  }

  test("null EU status (no personal data saved yet) is rejected with P0004", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const result = await saveValidAdditionalInfo(client, applicantId);
    expectRpcError(result, "P0004");
  });

  describe("EU applicant", () => {
    test("insurance fields required and saved", async () => {
      const applicantId = await freshEuApplicant();
      expectRpcSuccess(
        await saveValidAdditionalInfo(client, applicantId, {
          insuranceType: "privat",
          insuranceStatus: "family",
          providerName: "Barmer",
        }),
      );
      const { data } = await client
        .from("applicant_profiles")
        .select("insurance_type, insurance_status, provider_name")
        .eq("applicant_id", applicantId)
        .single();
      expect(data).toMatchObject({
        insurance_type: "privat",
        insurance_status: "family",
        provider_name: "Barmer",
      });
    });

    test("permit fields are forced null regardless of supplied values", async () => {
      const applicantId = await freshEuApplicant();
      expectRpcSuccess(
        await saveValidAdditionalInfo(client, applicantId, {
          hasResidencePermit: true,
          hasWorkPermit: true,
          permitValidUntil: "2027-01-01",
        }),
      );
      const { data } = await client
        .from("applicant_profiles")
        .select("has_residence_permit, has_work_permit, permit_valid_until")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.has_residence_permit).toBeNull();
      expect(data?.has_work_permit).toBeNull();
      expect(data?.permit_valid_until).toBeNull();
    });
  });

  describe("non-EU applicant", () => {
    test("residence-permit answer is required", async () => {
      const applicantId = await freshNonEuApplicant();
      const result = await saveValidAdditionalInfo(client, applicantId, {
        hasResidencePermit: null,
        hasWorkPermit: false,
      });
      expectRpcError(result, "P0004");
    });

    test("work-permit answer is required", async () => {
      const applicantId = await freshNonEuApplicant();
      const result = await saveValidAdditionalInfo(client, applicantId, {
        hasResidencePermit: false,
        hasWorkPermit: null,
      });
      expectRpcError(result, "P0004");
    });

    test("valid permit answers persist", async () => {
      const applicantId = await freshNonEuApplicant();
      expectRpcSuccess(
        await saveValidAdditionalInfo(client, applicantId, {
          hasResidencePermit: true,
          hasWorkPermit: false,
        }),
      );
      const { data } = await client
        .from("applicant_profiles")
        .select("has_residence_permit, has_work_permit")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.has_residence_permit).toBe(true);
      expect(data?.has_work_permit).toBe(false);
    });

    test("permit-valid-until is optional", async () => {
      const applicantId = await freshNonEuApplicant();
      expectRpcSuccess(
        await saveValidAdditionalInfo(client, applicantId, {
          hasResidencePermit: true,
          hasWorkPermit: true,
          permitValidUntil: null,
        }),
      );
      const { data } = await client
        .from("applicant_profiles")
        .select("permit_valid_until")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.permit_valid_until).toBeNull();
    });

    test("insurance enums cast correctly", async () => {
      const applicantId = await freshNonEuApplicant();
      expectRpcSuccess(
        await saveValidAdditionalInfo(client, applicantId, {
          insuranceType: "gesetzlich",
          insuranceStatus: "self",
          hasResidencePermit: false,
          hasWorkPermit: false,
        }),
      );
      const { data } = await client
        .from("applicant_profiles")
        .select("insurance_type, insurance_status")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.insurance_type).toBe("gesetzlich");
      expect(data?.insurance_status).toBe("self");
    });

    test("malformed insurance enum value is rejected", async () => {
      const applicantId = await freshNonEuApplicant();
      const result = await client.rpc("update_additional_info", {
        p_applicant_id: applicantId,
        p_insurance_type: "not-a-real-enum",
        p_insurance_status: "self",
        p_provider_name: "AOK",
        p_has_residence_permit: false,
        p_has_work_permit: false,
        p_permit_valid_until: null,
      });
      expect(result.error).not.toBeNull();
    });
  });

  test("no emergency-contact columns exist on applicant_profiles", async () => {
    const { rows } = await dbPool.query(
      `select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'applicant_profiles'
         and column_name ilike '%emergency%'`,
    );
    expect(rows).toHaveLength(0);
  });

  test("current_step advances monotonically to at least 6", async () => {
    const applicantId = await freshEuApplicant();
    expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
    const { data } = await client.from("applicants").select("current_step").eq("id", applicantId).single();
    expect(data?.current_step).toBeGreaterThanOrEqual(6);
  });

  test("submitted applicant is rejected with the edit-lock error (P0003)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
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
    const result = await saveValidAdditionalInfo(client, applicantId, { providerName: "Should Not Save" });
    expectRpcError(result, "P0003");
  });

  test("missing applicant returns P0002", async () => {
    const result = await saveValidAdditionalInfo(client, "00000000-0000-0000-0000-000000000000");
    expectRpcError(result, "P0002");
  });

  test("anon cannot execute update_additional_info", async () => {
    const applicantId = await freshEuApplicant();
    const anon = createTestAnonClient();
    const result = await saveValidAdditionalInfo(anon, applicantId);
    expectPermissionDenied(result);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("additional-info RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
