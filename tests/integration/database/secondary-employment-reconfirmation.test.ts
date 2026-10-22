import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAddress,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { createSubmittedApplicant, saveSection } from "../../helpers/staff-edit-fixtures";

// Nebenbeschäftigung reconfirmation (20261105090000 + 20261105110000): the question changed from "Sind Sie bereits
// beschäftigt oder üben Sie eine weitere Nebenbeschäftigung aus?" to "Üben Sie aktuell eine Nebenbeschäftigung aus?".
// An old Ja may have meant a main employment, so it only counts once secondary_employment_confirmed_at is set -
// by an explicit answer under the revised wording, never by an unrelated save, never by a backfill.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const MARKER = "secondary_employment_confirmed_at";

describe.skipIf(!hasIsolatedTestEnvironment)("Nebenbeschäftigung reconfirmation — database layer", { timeout: 120_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  let office: { userId: string; role: "office" };

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    const o = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" });
    office = { userId: o.userId, role: "office" };
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await pool.end();
  });

  const row = async (applicantId: string) =>
    (await pool.query(`select has_secondary_employment as ja, ${MARKER} as marker from public.applicant_profiles where applicant_id = $1`, [applicantId]))
      .rows[0] as { ja: boolean | null; marker: Date | null };
  const setHistorical = (applicantId: string, ja: boolean | null) =>
    pool.query(`update public.applicant_profiles set has_secondary_employment = $2, ${MARKER} = null where applicant_id = $1`, [applicantId, ja]);
  const complete = async (applicantId: string) =>
    (await pool.query("select public.internal_employment_answers_complete($1) as c", [applicantId])).rows[0].c as boolean;
  const submitLegacy = (applicantId: string) =>
    client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: "test-v1",
    });
  const typedYes = { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job" };

  async function inProgress(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    return applicantId;
  }

  describe("storage", () => {
    test("the marker is a nullable timestamptz with no default; fresh and existing rows are NULL", async () => {
      const { rows } = await pool.query(
        `select data_type, is_nullable, column_default from information_schema.columns
          where table_schema = 'public' and table_name = 'applicant_profiles' and column_name = $1`,
        [MARKER],
      );
      expect(rows).toEqual([{ data_type: "timestamp with time zone", is_nullable: "YES", column_default: null }]);
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expect((await row(applicantId)).marker).toBeNull();
    });

    test("exactly one update_employment_v2 exists and it has the optional confirmation parameter", async () => {
      const { rows } = await pool.query(
        `select pronargs, pg_get_function_identity_arguments(oid) as args from pg_proc
          where pronamespace = 'public'::regnamespace and proname = 'update_employment_v2'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].pronargs).toBe(20);
      expect(rows[0].args).toContain("p_secondary_question_confirmed boolean");
    });
  });

  describe("who may set the marker", () => {
    test("only an explicit confirmation from the application sets it - for Ja and for Nein", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { ...typedYes, secondaryQuestionConfirmed: true }));
      const yes = await row(applicantId);
      expect(yes.ja).toBe(true);
      expect(yes.marker).not.toBeNull();

      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { hasSecondaryEmployment: false, secondaryEmploymentType: null, secondaryQuestionConfirmed: true }));
      expect((await row(applicantId)).marker).not.toBeNull();
    });

    test("an older application build (parameter omitted) never confirms, and its save clears an earlier confirmation", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { ...typedYes, secondaryQuestionConfirmed: null }));
      expect(await row(applicantId)).toMatchObject({ ja: true, marker: null });

      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { ...typedYes, secondaryQuestionConfirmed: true }));
      expect((await row(applicantId)).marker).not.toBeNull();
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { ...typedYes, secondaryQuestionConfirmed: null }));
      expect(await row(applicantId)).toMatchObject({ ja: true, marker: null });
    });

    test("the old update_employment function cannot confirm either", async () => {
      const id = await inProgress();
      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: true }));
      expect((await row(id)).marker).not.toBeNull();
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcSuccess(
        await client.rpc("update_employment", {
          p_applicant_id: applicantId,
          p_current_status: "job_seeking",
          p_other_current_status: null,
          p_desired_start_date: null,
          p_has_secondary_employment: true,
          p_secondary_employment_type: "mini_job",
          p_secondary_employment_other: null,
          p_apprenticeship_company_name: null,
        }),
      );
      expect(await row(applicantId)).toMatchObject({ ja: true, marker: null });
    });

    test("unrelated saves never confirm an old Ja and never change it", async () => {
      const id = await inProgress();
      await setHistorical(id, true);
      expect((await client.rpc("update_employment_current_status", { p_applicant_id: id, p_current_status: "job_seeking" })).error).toBeNull();
      expectRpcSuccess(await saveValidPersonalData(client, id));
      expectRpcSuccess(await saveValidAddress(client, id));
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: true }));
      expect(await row(id)).toMatchObject({ ja: true, marker: null });
    });
  });

  describe("completeness and the submit gate", () => {
    test("an old Ja is incomplete until reconfirmed; Nein needs nothing; the stored answer never changes", async () => {
      const id = await inProgress();
      expect(await complete(id)).toBe(true); // the helper's profile answers Nein

      await pool.query(`update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'mini_job', secondary_employer_name = 'Nebenjob GmbH', ${MARKER} = null where applicant_id = $1`, [id]);
      expect(await complete(id)).toBe(false);

      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: true }));
      expect(await complete(id)).toBe(true);

      await pool.query(`update public.applicant_profiles set has_secondary_employment = false, secondary_employment_type = null, secondary_employer_name = null, ${MARKER} = null where applicant_id = $1`, [id]);
      expect(await complete(id)).toBe(true);
    });

    test("a first submission with an unconfirmed old Ja is refused (P0008 employment_incomplete) and writes nothing", async () => {
      const id = await inProgress();
      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: true }));
      await pool.query(`update public.applicant_profiles set ${MARKER} = null where applicant_id = $1`, [id]);

      const error = expectRpcError(await submitLegacy(id), "P0008");
      expect(error.hint).toBe("employment_incomplete");
      expect((await pool.query("select status from public.applicants where id = $1", [id])).rows[0].status).toBe("in_progress");
      expect(Number((await pool.query("select count(*) from public.applicant_submissions where applicant_id = $1", [id])).rows[0].count)).toBe(0);
      expect(await row(id)).toMatchObject({ ja: true, marker: null });

      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: true }));
      expectRpcSuccess(await submitLegacy(id));
    });

    test("a stale old-wording form (its save carries no confirmation) leaves an old Ja unconfirmed and the submission is still refused", async () => {
      const id = await inProgress();
      await pool.query(`update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'mini_job', secondary_employer_name = 'Nebenjob GmbH', ${MARKER} = null where applicant_id = $1`, [id]);

      // what the application sends for a request without a valid wording marker: p_secondary_question_confirmed = null
      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: null }));
      expect(await row(id)).toMatchObject({ ja: true, marker: null });
      expect(await complete(id)).toBe(false);

      const error = expectRpcError(await submitLegacy(id), "P0008");
      expect(error.hint).toBe("employment_incomplete");
      expect((await pool.query("select status from public.applicants where id = $1", [id])).rows[0].status).toBe("in_progress");

      // only the revised form (confirmation sent) resolves it
      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: true }));
      expectRpcSuccess(await submitLegacy(id));
    });

    test("an existing Nein is submitted without any reconfirmation", async () => {
      const id = await inProgress();
      await setHistorical(id, false);
      expectRpcSuccess(await submitLegacy(id));
    });

    test("a historical submitted applicant with an old Ja stays valid: replay is idempotent and nothing is changed", async () => {
      const id = await inProgress();
      expectRpcSuccess(await saveValidEmploymentV2(client, id, { ...typedYes, secondaryQuestionConfirmed: true }));
      expectRpcSuccess(await submitLegacy(id));
      await pool.query(`update public.applicant_profiles set ${MARKER} = null where applicant_id = $1`, [id]);

      expectRpcSuccess(await submitLegacy(id));
      expect(await row(id)).toMatchObject({ ja: true, marker: null });
      expect((await pool.query("select status from public.applicants where id = $1", [id])).rows[0].status).toBe("submitted");
    });
  });

  describe("read models", () => {
    test("Office returns the marker as stored: NULL for an old Ja, a timestamp once confirmed", async () => {
      const id = await createSubmittedApplicant(client, tracker, { link: false });
      await pool.query(`update public.applicant_profiles set has_secondary_employment = true, ${MARKER} = null where applicant_id = $1`, [id]);
      const detail = async () =>
        (expectRpcSuccess(await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Mannheim" })) as Array<Record<string, unknown>>)[0];
      expect((await detail())[MARKER]).toBeNull();
      await pool.query(`update public.applicant_profiles set ${MARKER} = now() where applicant_id = $1`, [id]);
      expect((await detail())[MARKER]).not.toBeNull();
    });
  });

  describe("staff corrections", () => {
    test("a staff member who explicitly changes the answer confirms it; other changes and an unchanged Ja do not", async () => {
      const id = await createSubmittedApplicant(client, tracker, { link: false });
      await pool.query(`update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'mini_job', secondary_employer_name = 'Nebenjob GmbH', ${MARKER} = null where applicant_id = $1`, [id]);

      // an unrelated change in the same section: the old Ja stays unconfirmed
      expect((await saveSection(client, office, id, "employment", { current_employer_name: "Neue GmbH" }, pool)).outcome).toBe("saved");
      expect(await row(id)).toMatchObject({ ja: true, marker: null });

      // an explicit Ja -> Nein is a confirmed answer
      const nein = await saveSection(client, office, id, "employment", { has_secondary_employment: false, secondary_employment_type: null, secondary_employment_other: null, secondary_employer_name: null }, pool);
      expect(nein.outcome).toBe("saved");
      expect(await row(id)).toMatchObject({ ja: false });
      expect((await row(id)).marker).not.toBeNull();

      // and an explicit Nein -> Ja
      await saveSection(client, office, id, "employment", { has_secondary_employment: true, secondary_employment_type: "part_time", secondary_employer_name: "Neben GmbH" }, pool);
      expect(await row(id)).toMatchObject({ ja: true });
      expect((await row(id)).marker).not.toBeNull();
    });
  });
});
