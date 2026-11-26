import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("Nicht angetreten / Nicht erforderlich", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let adminId: string;
  const adminEmail = generateSyntheticOfficeEmail();
  let otherBranchUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    adminId = (await ensureTestAdminUser(client, dbPool, { email: adminEmail, password: "Test-Password-1!" })).userId;
    otherBranchUserId = (await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, adminEmail);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.end();
  });

  async function applicantWithRequirements() {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    const { data } = await client.from("applicant_document_requirements").select("id, document_type").eq("applicant_id", applicantId);
    return { applicantId, email, requirements: data as { id: string; document_type: string }[] };
  }

  const suppress = (applicantId: string, userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_suppress_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });

  describe("Nicht erforderlich (document)", () => {
    test("persists exactly one mark, for that requirement", async () => {
      const { applicantId, requirements } = await applicantWithRequirements();
      const [first] = requirements;

      const result = expectRpcSuccess(
        await client.rpc("office_set_document_not_required", {
          p_applicant_id: applicantId,
          p_requirement_id: first.id,
          p_office_user_id: adminId,
          p_office_branch: "Mannheim",
        }),
      ) as { outcome: string }[];
      expect(result[0].outcome).toBe("marked");

      const { data } = await client
        .from("applicant_document_requirement_waivers")
        .select("requirement_id, waived_by")
        .eq("applicant_id", applicantId);
      expect(data).toEqual([{ requirement_id: first.id, waived_by: adminId }]);
    });

    test("repeating is idempotent", async () => {
      const { applicantId, requirements } = await applicantWithRequirements();
      const args = {
        p_applicant_id: applicantId,
        p_requirement_id: requirements[0].id,
        p_office_user_id: adminId,
        p_office_branch: "Mannheim",
      };
      await client.rpc("office_set_document_not_required", args);
      const again = expectRpcSuccess(await client.rpc("office_set_document_not_required", args)) as { outcome: string }[];
      expect(again[0].outcome).toBe("already_marked");
    });

    test("neither an Office user nor an Administrator with another branch selected can mark, and nothing is written", async () => {
      const { applicantId, requirements } = await applicantWithRequirements();
      for (const [userId, branch, code] of [
        [otherBranchUserId, "Hannover", "42501"],
        [otherBranchUserId, "Mannheim", "P0002"],
        [officeUserId, "Mannheim", "42501"],
      ]) {
        expectRpcError(
          await client.rpc("office_set_document_not_required", {
            p_applicant_id: applicantId,
            p_requirement_id: requirements[0].id,
            p_office_user_id: userId,
            p_office_branch: branch,
          }),
          code,
        );
      }
      expectRpcError(
        await client.rpc("office_set_document_not_required", {
          p_applicant_id: applicantId,
          p_requirement_id: requirements[0].id,
          p_office_user_id: adminId,
          p_office_branch: "Hannover",
        }),
        "P0002",
      );
      const { data } = await client.from("applicant_document_requirement_waivers").select("requirement_id").eq("applicant_id", applicantId);
      expect(data).toEqual([]);
    });

    test("a requirement of a different applicant is rejected", async () => {
      const a = await applicantWithRequirements();
      const b = await applicantWithRequirements();
      expectRpcError(
        await client.rpc("office_set_document_not_required", {
          p_applicant_id: a.applicantId,
          p_requirement_id: b.requirements[0].id,
          p_office_user_id: adminId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("works for an already submitted applicant", async () => {
      const { applicantId, requirements } = await applicantWithRequirements();
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [applicantId]);
      const result = expectRpcSuccess(
        await client.rpc("office_set_document_not_required", {
          p_applicant_id: applicantId,
          p_requirement_id: requirements[0].id,
          p_office_user_id: adminId,
          p_office_branch: "Mannheim",
        }),
      ) as { outcome: string }[];
      expect(result[0].outcome).toBe("marked");
    });
  });

  describe("Nicht angetreten (applicant)", () => {
    test("an in-progress applicant is excluded from automatic reminder candidates and no reminder can be claimed for it afterwards", async () => {
      const { applicantId, email } = await applicantWithRequirements();
      await dbPool.query("update public.applicants set first_activity_at = now() - interval '10 days' where id = $1", [applicantId]);

      // Schedule v2 is anchored on the submission: an in-progress applicant is never due.
      const before = expectRpcSuccess(await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard", p_effective_from: "2000-01-01T00:00:00Z" })) as { applicant_id: string }[];
      expect(before.some((row) => row.applicant_id === applicantId)).toBe(false);

      const outcome = expectRpcSuccess(await suppress(applicantId)) as { outcome: string }[];
      expect(outcome[0].outcome).toBe("suppressed");

      for (const category of ["standard", "infection_protection"]) {
        const after = expectRpcSuccess(await client.rpc("internal_list_automatic_reminder_candidates", { p_category: category, p_effective_from: "2000-01-01T00:00:00Z" })) as { applicant_id: string }[];
        expect(after.some((row) => row.applicant_id === applicantId)).toBe(false);
      }
      const claim = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["passport"],
        }),
      ) as unknown[];
      expect(claim).toHaveLength(0);
    });

    test("the state helper reports started and suppressed flags (service role cannot read applicants directly)", async () => {
      const { applicantId } = await applicantWithRequirements();
      const read = async () =>
        (expectRpcSuccess(await client.rpc("office_not_attended_states", { p_applicant_ids: [applicantId] })) as {
          started: boolean;
          suppressed: boolean;
        }[])[0];
      await dbPool.query("update public.applicants set first_activity_at = now() where id = $1", [applicantId]);
      expect(await read()).toMatchObject({ started: true, suppressed: false });
      await suppress(applicantId);
      expect(await read()).toMatchObject({ started: true, suppressed: true });
    });

    test("a submitted applicant cannot be marked", async () => {
      const { applicantId } = await applicantWithRequirements();
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [applicantId]);
      const outcome = expectRpcSuccess(await suppress(applicantId)) as { outcome: string }[];
      expect(outcome[0].outcome).toBe("not_suppressible");
    });

    test("another branch cannot mark it", async () => {
      const { applicantId } = await applicantWithRequirements();
      expectRpcError(await suppress(applicantId, otherBranchUserId, "Hannover"), "P0002");
    });

    test("data and documents are preserved when marked", async () => {
      const { applicantId, requirements } = await applicantWithRequirements();
      await suppress(applicantId);
      const { count } = await client
        .from("applicant_document_requirements")
        .select("id", { count: "exact", head: true })
        .eq("applicant_id", applicantId);
      expect(count).toBe(requirements.length);
      const { data } = await client.from("applicants").select("status").eq("id", applicantId).single();
      expect(data?.status).toBe("in_progress");
    });

    test("submitting afterwards takes priority: the mark is removed and the applicant is reminder-eligible again", async () => {
      const { applicantId } = await applicantWithRequirements();
      await dbPool.query("update public.applicants set first_activity_at = now() - interval '10 days' where id = $1", [applicantId]);
      await suppress(applicantId);

      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '30 hours' where id = $1", [applicantId]);

      const { data } = await client.from("applicant_onboarding_suppressions").select("applicant_id").eq("applicant_id", applicantId);
      expect(data).toEqual([]);
      const candidates = expectRpcSuccess(await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard", p_effective_from: "2000-01-01T00:00:00Z" })) as { applicant_id: string }[];
      expect(candidates.some((row) => row.applicant_id === applicantId)).toBe(true);
    });
  });
});
