import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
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
  "identity_document",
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

  test("EU applicant: infection_protection_instruction only — no identity_document (Ticket P1), no permits", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction"]);

    const { data: allRows } = await client
      .from("applicant_document_requirements")
      .select("document_type")
      .eq("applicant_id", applicantId);
    expect((allRows ?? []).map((r) => r.document_type)).not.toContain("identity_document");
  });

  test("Ticket P1: a historical identity_document requirement (seeded before retirement) is left exactly as-is and is never returned as applicable", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    // Simulates the pre-P1 seeding result directly — no RPC creates this row any more.
    const { rows: inserted } = await dbPool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required, max_files, reason)
       values ($1, 'identity_document', true, 2, 'Personalausweis oder Reisepass.')
       returning id, is_required, max_files, reason, created_at`,
      [applicantId],
    );

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction"]);

    const { rows: after } = await dbPool.query(
      "select id, is_required, max_files, reason, created_at from public.applicant_document_requirements where applicant_id = $1 and document_type = 'identity_document'",
      [applicantId],
    );
    expect(after).toEqual(inserted);
  });

  // UX refinement ticket, Change 3: residence_permit/work_permit
  // applicability no longer depends on any prior yes/no answer — every
  // non-EU applicant sees both, unconditionally and non-blocking
  // (is_required=false), replacing the old four permit-answer-driven
  // combinations this single test now covers.
  test("non-EU applicant: infection_protection_instruction + residence_permit + work_permit, unconditionally", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });

    const types = await seededTypes(applicantId);
    expect(types).toEqual(["infection_protection_instruction", "residence_permit", "work_permit"]);
  });

  test("non-EU applicant: residence_permit and work_permit are seeded as is_required=false", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { data: rows } = await client
      .from("applicant_document_requirements")
      .select("document_type, is_required")
      .eq("applicant_id", applicantId)
      .in("document_type", ["residence_permit", "work_permit"]);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ document_type: "residence_permit", is_required: false }),
        expect.objectContaining({ document_type: "work_permit", is_required: false }),
      ]),
    );
  });

  test("school_student: optional school_certificate seeded (EU)", async () => {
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

  test("history preserved when applicability changes (nationality switches non-EU -> EU)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    // Switch to EU — residence_permit stops being applicable, but its
    // historical row must remain.
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    const currentlyApplicable = await seededTypes(applicantId);
    expect(currentlyApplicable).not.toContain("residence_permit");

    const { data: allRows } = await client
      .from("applicant_document_requirements")
      .select("document_type")
      .eq("applicant_id", applicantId);
    expect((allRows ?? []).map((r) => r.document_type)).toContain("residence_permit");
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
