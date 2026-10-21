import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  berlinTodayForTest,
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidBankDetails,
  saveValidEmploymentV2,
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// office_get_applicant_detail_v2 (T1, 20261017110000_employment_v2_rpcs.sql):
// the additive twin of office_get_applicant_detail that also returns the new
// employment columns. The old function must stay in place and unchanged.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

type Row = Record<string, unknown>;

describe.skipIf(!hasIsolatedTestEnvironment)("office_get_applicant_detail_v2", { timeout: 60_000 }, () => {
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

  async function newApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  const v2 = async (applicantId: string, branch: string | null = "Mannheim") =>
    client.rpc("office_get_applicant_detail_v2", { p_applicant_id: applicantId, p_office_branch: branch });
  const v1 = async (applicantId: string, branch: string | null = "Mannheim") =>
    client.rpc("office_get_applicant_detail", { p_applicant_id: applicantId, p_office_branch: branch });

  test("returns the new employment fields", async () => {
    const applicantId = await newApplicant();
    await completeEuApplicantProfile(client, applicantId);
    const to = berlinTodayForTest().iso;
    const { rows: shifted } = await dbPool.query("select ($1::date - 14)::text as d", [to]);
    expectRpcSuccess(
      await saveValidEmploymentV2(client, applicantId, {
        currentEmployerName: "Beispiel GmbH",
        currentEmploymentType: "part_time",
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "ZA AG",
        priorAgencyClientName: "Kunde GmbH",
        priorAgencyFrom: shifted[0].d,
        priorAgencyTo: to,
        hadShortTermEmploymentThisYear: true,
        shortTermEmploymentDays: 17,
      }),
    );

    const rows = expectRpcSuccess(await v2(applicantId)) as Row[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      applicant_id: applicantId,
      current_status: "employed",
      current_employer_name: "Beispiel GmbH",
      current_employment_type: "part_time",
      had_temp_agency_employment_18m: true,
      prior_agency_employer_name: "ZA AG",
      prior_agency_client_name: "Kunde GmbH",
      prior_agency_from: shifted[0].d,
      prior_agency_to: to,
      had_short_term_employment_this_year: true,
      short_term_employment_days: 17,
      short_term_employment_year: berlinTodayForTest().year,
    });
  });

  test("an old applicant (new columns NULL) is returned with NULLs, existing data intact", async () => {
    const applicantId = await newApplicant();
    await completeEuApplicantProfile(client, applicantId);
    const row = (expectRpcSuccess(await v2(applicantId)) as Row[])[0];
    for (const column of [
      "current_employer_name",
      "current_employment_type",
      "had_temp_agency_employment_18m",
      "prior_agency_employer_name",
      "prior_agency_from",
      "prior_agency_to",
      "prior_agency_client_name",
      "had_short_term_employment_this_year",
      "short_term_employment_days",
      "short_term_employment_year",
    ]) {
      expect(row[column]).toBeNull();
    }
    expect(row.first_name).not.toBeNull();
    expect(row.current_status).toBe("employed");
  });

  test("every column of the old function is returned unchanged (existing fields preserved)", async () => {
    const applicantId = await newApplicant();
    await completeEuApplicantProfile(client, applicantId);
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { taxId: "12345678903", socialSecurityNumber: "12010180A123" }));
    expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "working_student", currentEmployerName: "Werk" }));

    const old = (expectRpcSuccess(await v1(applicantId)) as Row[])[0];
    const next = (expectRpcSuccess(await v2(applicantId)) as Row[])[0];
    expect(Object.keys(old).length).toBeGreaterThan(40);
    for (const key of Object.keys(old)) {
      expect(next[key], key).toEqual(old[key]);
    }
    // +11 employment columns (T1) +2: the Steuer-ID follow-up answer and the Nebenbeschäftigung confirmation marker.
    expect(Object.keys(next).length).toBe(Object.keys(old).length + 13);
    expect(next.current_status).toBe("working_student");
  });

  test("branch isolation: another branch's applicant and a nonexistent applicant are indistinguishable (P0002); a missing branch is P0004", async () => {
    const applicantId = await newApplicant();
    await completeEuApplicantProfile(client, applicantId);

    const wrongBranch = expectRpcError(await v2(applicantId, "Hannover"), "P0002");
    const missing = expectRpcError(await v2(ZERO_UUID, "Mannheim"), "P0002");
    expect(wrongBranch.message.replace(applicantId, "<id>")).toBe(missing.message.replace(ZERO_UUID, "<id>"));
    expectRpcError(await v2(applicantId, null), "P0004");

    // Same semantics as the old function.
    expectRpcError(await v1(applicantId, "Hannover"), "P0002");
    expectRpcError(await v1(applicantId, null), "P0004");
  });

  test("the old office_get_applicant_detail still exists with its original column set (no new columns)", async () => {
    const applicantId = await newApplicant();
    await completeEuApplicantProfile(client, applicantId);
    const row = (expectRpcSuccess(await v1(applicantId)) as Row[])[0];
    expect(row).not.toHaveProperty("current_employer_name");
    expect(row).toHaveProperty("social_security_number");
    expect(row).toHaveProperty("salutation");
  });
});
