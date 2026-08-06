import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidEmployment,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const OBSOLETE_TYPES = [
  "apprenticeship_document",
  "curriculum_vitae",
  "driver_license",
  "certificates",
  "other_document",
];

describe.skipIf(!hasIsolatedTestEnvironment)("seed_applicant_document_requirements", () => {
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

  async function seededTypes(applicantId: string): Promise<string[]> {
    const { data, error } = await client.rpc("seed_applicant_document_requirements", {
      p_applicant_id: applicantId,
    });
    expect(error).toBeNull();
    return (data as { document_type: string }[]).map((r) => r.document_type).sort();
  }

  test("EU applicant: identity_document + infection_protection_instruction, no permits", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["identity_document", "infection_protection_instruction"]);
  });

  test("non-EU applicant, neither permit: only infection_protection_instruction", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: false, hasWorkPermit: false });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction"]);
  });

  test("non-EU applicant, residence permit only", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: true, hasWorkPermit: false });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction", "residence_permit"]);
  });

  test("non-EU applicant, work permit only", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: false, hasWorkPermit: true });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction", "work_permit"]);
  });

  test("non-EU applicant, both permits", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: true, hasWorkPermit: true });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction", "residence_permit", "work_permit"]);
  });

  test("school_student: optional school_certificate seeded alongside identity_document (EU)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await saveValidEmployment(client, applicantId, { currentStatus: "school_student" });

    const types = await seededTypes(applicantId);
    expect(types).toContain("school_certificate");
    expect(types).not.toContain("university_enrollment_certificate");
  });

  test("university_student: optional enrollment certificate seeded", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await saveValidEmployment(client, applicantId, { currentStatus: "university_student" });

    const types = await seededTypes(applicantId);
    expect(types).toContain("university_enrollment_certificate");
    expect(types).not.toContain("school_certificate");
  });

  test("apprentice: no apprenticeship_document, no school/university certificate", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await saveValidEmployment(client, applicantId, {
      currentStatus: "apprentice",
      apprenticeshipCompanyName: "Acme GmbH",
    });

    const types = await seededTypes(applicantId);
    expect(types).not.toContain("apprenticeship_document");
    expect(types).not.toContain("school_certificate");
    expect(types).not.toContain("university_enrollment_certificate");
  });

  test("employed/other: no school/university certificate", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await saveValidEmployment(client, applicantId, { currentStatus: "employed" });

    const types = await seededTypes(applicantId);
    expect(types).not.toContain("school_certificate");
    expect(types).not.toContain("university_enrollment_certificate");
  });

  test.each(OBSOLETE_TYPES)("obsolete type %s never seeds regardless of profile", async (obsoleteType) => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: true, hasWorkPermit: true });
    await saveValidEmployment(client, applicantId, {
      currentStatus: "apprentice",
      apprenticeshipCompanyName: "Acme GmbH",
    });

    const types = await seededTypes(applicantId);
    expect(types).not.toContain(obsoleteType);
  });

  test("idempotency: calling twice with no profile change reuses the same requirement IDs, no duplicates", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });

    const { data: first } = await client.rpc("seed_applicant_document_requirements", {
      p_applicant_id: applicantId,
    });
    const { data: second } = await client.rpc("seed_applicant_document_requirements", {
      p_applicant_id: applicantId,
    });

    const firstIds = (first as { requirement_id: string; document_type: string }[])
      .sort((a, b) => a.document_type.localeCompare(b.document_type))
      .map((r) => r.requirement_id);
    const secondIds = (second as { requirement_id: string; document_type: string }[])
      .sort((a, b) => a.document_type.localeCompare(b.document_type))
      .map((r) => r.requirement_id);
    expect(secondIds).toEqual(firstIds);

    const { data: allRows } = await client
      .from("applicant_document_requirements")
      .select("document_type")
      .eq("applicant_id", applicantId);
    const types = (allRows ?? []).map((r) => r.document_type);
    expect(new Set(types).size).toBe(types.length);
  });

  test("history preserved when applicability changes (nationality switches EU -> non-EU)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    // Switch to non-EU with both permits — identity_document stops
    // being applicable, but its historical row must remain.
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, { hasResidencePermit: true, hasWorkPermit: true });
    const currentlyApplicable = await seededTypes(applicantId);
    expect(currentlyApplicable).not.toContain("identity_document");

    const { data: allRows } = await client
      .from("applicant_document_requirements")
      .select("document_type")
      .eq("applicant_id", applicantId);
    expect((allRows ?? []).map((r) => r.document_type)).toContain("identity_document");
  });

  test("due_at/created_at remain stable across a reseed that doesn't change is_required/reason/max_files", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { rows: before } = await dbPool.query(
      `select document_type, created_at, due_at from public.applicant_document_requirements where applicant_id = $1 order by document_type`,
      [applicantId],
    );

    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { rows: after } = await dbPool.query(
      `select document_type, created_at, due_at from public.applicant_document_requirements where applicant_id = $1 order by document_type`,
      [applicantId],
    );

    expect(after).toEqual(before);
  });

  test.each(["submitted", "completed", "archived"])(
    "%s applicant status is still readable/reseedable",
    async (status) => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
      await dbPool.query("update public.applicants set status = $2 where id = $1", [applicantId, status]);

      const result = await client.rpc("seed_applicant_document_requirements", {
        p_applicant_id: applicantId,
      });
      expectRpcSuccess(result);
    },
  );

  test("anon cannot execute seed_applicant_document_requirements", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const anon = createTestAnonClient();
    const result = await anon.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    expectPermissionDenied(result);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("document-seeding RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
