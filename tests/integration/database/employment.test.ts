import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmployment,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("update_employment", () => {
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

  test.each(["employed", "job_seeking", "school_student", "university_student", "other"])(
    "accepts currentStatus=%s with its own required fields",
    async (status) => {
      const applicantId = await freshApplicant();
      const result = await saveValidEmployment(client, applicantId, {
        currentStatus: status,
        otherCurrentStatus: status === "other" ? "Praktikant" : null,
      });
      expectRpcSuccess(result);
    },
  );

  test("accepts currentStatus=apprentice with a company name", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidEmployment(client, applicantId, {
        currentStatus: "apprentice",
        apprenticeshipCompanyName: "Acme GmbH",
      }),
    );
  });

  test("hasSecondaryEmployment is required (null rejected)", async () => {
    const applicantId = await freshApplicant();
    const result = await client.rpc("update_employment", {
      p_applicant_id: applicantId,
      p_current_status: "employed",
      p_other_current_status: null,
      p_desired_start_date: null,
      p_has_secondary_employment: null,
      p_secondary_employment_type: null,
      p_secondary_employment_other: null,
      p_apprenticeship_company_name: null,
    });
    expectRpcError(result, "P0004");
  });

  test("hasSecondaryEmployment=true without a type is rejected", async () => {
    const applicantId = await freshApplicant();
    const result = await saveValidEmployment(client, applicantId, {
      hasSecondaryEmployment: true,
      secondaryEmploymentType: null,
    });
    expectRpcError(result, "P0004");
  });

  test("type=other without an explanation is rejected", async () => {
    const applicantId = await freshApplicant();
    const result = await saveValidEmployment(client, applicantId, {
      hasSecondaryEmployment: true,
      secondaryEmploymentType: "other",
      secondaryEmploymentOther: null,
    });
    expectRpcError(result, "P0004");
  });

  test("switching secondaryEmploymentType away from other clears the stored explanation", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidEmployment(client, applicantId, {
        hasSecondaryEmployment: true,
        secondaryEmploymentType: "other",
        secondaryEmploymentOther: "Freelance work",
      }),
    );
    expectRpcSuccess(
      await saveValidEmployment(client, applicantId, {
        hasSecondaryEmployment: true,
        secondaryEmploymentType: "mini_job",
        secondaryEmploymentOther: "stale text that must be cleared",
      }),
    );
    const { data } = await client
      .from("applicant_profiles")
      .select("secondary_employment_other")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.secondary_employment_other).toBeNull();
  });

  test("apprentice requires a company name", async () => {
    const applicantId = await freshApplicant();
    const result = await saveValidEmployment(client, applicantId, {
      currentStatus: "apprentice",
      apprenticeshipCompanyName: null,
    });
    expectRpcError(result, "P0004");
  });

  test("switching away from apprentice clears the stored company name", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidEmployment(client, applicantId, {
        currentStatus: "apprentice",
        apprenticeshipCompanyName: "Acme GmbH",
      }),
    );
    expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "employed" }));
    const { data } = await client
      .from("applicant_profiles")
      .select("apprenticeship_company_name")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.apprenticeship_company_name).toBeNull();
  });

  test("currentStatus=other requires other_status text", async () => {
    const applicantId = await freshApplicant();
    const result = await saveValidEmployment(client, applicantId, {
      currentStatus: "other",
      otherCurrentStatus: null,
    });
    expectRpcError(result, "P0004");
  });

  test("desiredStartDate is nullable", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidEmployment(client, applicantId, { desiredStartDate: null }));
    const { data } = await client
      .from("applicant_profiles")
      .select("desired_start_date")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.desired_start_date).toBeNull();
  });

  test("malformed enum value (secondaryEmploymentType) is rejected", async () => {
    const applicantId = await freshApplicant();
    const result = await client.rpc("update_employment", {
      p_applicant_id: applicantId,
      p_current_status: "employed",
      p_other_current_status: null,
      p_desired_start_date: null,
      p_has_secondary_employment: true,
      p_secondary_employment_type: "not-a-real-enum-value",
      p_secondary_employment_other: null,
      p_apprenticeship_company_name: null,
    });
    expect(result.error).not.toBeNull();
  });

  test("legacy unused columns (preferred_employment_type, weekly_hours, employment_priority) remain untouched", async () => {
    const applicantId = await freshApplicant();
    // Backfill legacy values directly — no live RPC writes to these
    // columns (retired by Ticket 5.11.3) — then confirm
    // update_employment leaves pre-existing values alone.
    await dbPool.query(
      `update public.applicant_profiles set preferred_employment_type = 'part_time', weekly_hours = 20, employment_priority = 'secondary' where applicant_id = $1`,
      [applicantId],
    );
    expectRpcSuccess(await saveValidEmployment(client, applicantId));
    const { data } = await client
      .from("applicant_profiles")
      .select("preferred_employment_type, weekly_hours, employment_priority")
      .eq("applicant_id", applicantId)
      .single();
    expect(data).toMatchObject({
      preferred_employment_type: "part_time",
      weekly_hours: 20,
      employment_priority: "secondary",
    });
  });

  test("current_step advances monotonically to at least 4", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidEmployment(client, applicantId));
    const { data } = await client.from("applicants").select("current_step").eq("id", applicantId).single();
    expect(data?.current_step).toBeGreaterThanOrEqual(4);
  });

  test("submitted applicant is rejected with the edit-lock error (P0003)", async () => {
    const applicantId = await freshApplicant();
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
    const result = await saveValidEmployment(client, applicantId, { currentStatus: "job_seeking" });
    expectRpcError(result, "P0003");
  });

  test("missing applicant returns P0002", async () => {
    const result = await saveValidEmployment(client, "00000000-0000-0000-0000-000000000000");
    expectRpcError(result, "P0002");
  });

  test("anon cannot execute update_employment", async () => {
    const applicantId = await freshApplicant();
    const anon = createTestAnonClient();
    const result = await saveValidEmployment(anon, applicantId);
    expectPermissionDenied(result);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("employment RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
