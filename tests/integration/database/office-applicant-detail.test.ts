import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidBankDetails,
  saveValidEmployment,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

type OfficeApplicantDetailRow = Record<string, unknown> & {
  applicant_id: string;
  status: string;
  submitted_at: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string;
  iban: string | null;
  tax_id: string | null;
  social_security_number: string | null;
};

type OfficeApplicantDocumentRow = {
  requirement_id: string;
  document_type: string;
  is_required: boolean;
  document_id: string | null;
  status: string | null;
  original_filename: string | null;
  uploaded_at: string | null;
  rejection_reason: string | null;
};

describe.skipIf(!hasIsolatedTestEnvironment)("office_get_applicant_detail", () => {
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

  async function getDetail(applicantId: string): Promise<OfficeApplicantDetailRow> {
    const result = await client.rpc("office_get_applicant_detail", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    const rows = expectRpcSuccess(result) as OfficeApplicantDetailRow[];
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  test("returns the stored salutation (Anrede)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { salutation: "Frau" }));

    expect((await getDetail(applicantId)).salutation).toBe("Frau");
  });

  test("a historical applicant without salutation is still returned, with salutation null", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    await dbPool.query("update public.applicant_profiles set salutation = null where applicant_id = $1", [
      applicantId,
    ]);

    const row = await getDetail(applicantId);
    expect(row.salutation).toBeNull();
    expect(row.first_name).not.toBeNull();
  });

  test("returns the correct applicant with correct profile fields round-tripped", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, {
      firstName: "Anna",
      lastName: "Muster",
      nationality: "Deutschland",
    });
    await saveValidBankDetails(client, applicantId, {
      accountHolder: "Anna Muster",
      iban: "DE89370400440532013000",
      taxId: "12345678901",
    });

    const row = await getDetail(applicantId);
    expect(row.applicant_id).toBe(applicantId);
    expect(row.email).toBe(email);
    expect(row.first_name).toBe("Anna");
    expect(row.last_name).toBe("Muster");
    expect(row.nationality).toBe("Deutschland");
    expect(row.account_holder).toBe("Anna Muster");
    // Raw values, unmasked — masking is the TS service layer's job
    // (lib/office/applicant-detail-service.ts), not the RPC's; this RPC
    // is service_role-only and never reachable from the browser.
    expect(row.iban).toBe("DE89370400440532013000");
    expect(row.tax_id).toBe("12345678901");
  });

  test("returns social_security_number unmasked when supplied (Ticket P1-A2)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId);
    await saveValidBankDetails(client, applicantId, { socialSecurityNumber: "65170839J003" });

    const row = await getDetail(applicantId);
    expect(row.social_security_number).toBe("65170839J003");
  });

  test("returns social_security_number as NULL for an applicant who never supplied one", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId);
    await saveValidBankDetails(client, applicantId);

    const row = await getDetail(applicantId);
    expect(row).toHaveProperty("social_security_number", null);
  });

  test("reflects submitted status and submitted_at after a real submission", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });

    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      }),
    );

    const row = await getDetail(applicantId);
    expect(row.status).toBe("submitted");
    expect(row.submitted_at).not.toBeNull();
  });

  test("an unknown applicant id is rejected with P0002", async () => {
    const result = await client.rpc("office_get_applicant_detail", {
      p_applicant_id: ZERO_UUID,
      p_office_branch: "Mannheim",
    });
    expectRpcError(result, "P0002");
  });

  test("never returns resume_token_hash, resume_token_id, or any other security/token column", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    // getDetail's p_office_branch ("Mannheim") only matches applicants whose
    // applicant_profiles.branch is set — a bare createSyntheticApplicant
    // leaves it null, so this must save personal data first.
    await saveValidPersonalData(client, applicantId);

    const row = await getDetail(applicantId);
    const keys = Object.keys(row);
    expect(keys).not.toContain("resume_token_hash");
    expect(keys).not.toContain("resume_token_id");
    expect(keys).not.toContain("storage_path");
  });

  test("current_status and additional-info fields round-trip for a non-EU applicant", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" });
    await saveValidAdditionalInfo(client, applicantId, {
      residencePermitValidUntil: "2028-01-01",
      workPermitValidUntil: null,
    });

    const row = await getDetail(applicantId);
    expect(row.is_eu_citizen).toBe(false);
    expect(row.residence_permit_valid_until).toBe("2028-01-01");
    expect(row.work_permit_valid_until).toBeNull();
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)("office_get_applicant_documents", () => {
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

  async function getDocuments(applicantId: string): Promise<OfficeApplicantDocumentRow[]> {
    const result = await client.rpc("office_get_applicant_documents", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
    return expectRpcSuccess(result) as OfficeApplicantDocumentRow[];
  }

  async function euApplicantWithSeededRequirements(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    return applicantId;
  }

  test("does not call seed_applicant_document_requirements itself: an unseeded applicant has zero requirement rows", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });

    const rows = await getDocuments(applicantId);
    expect(rows).toEqual([]);
  });

  test("required documents appear as not-yet-uploaded when seeded but never uploaded", async () => {
    const applicantId = await euApplicantWithSeededRequirements();

    const rows = await getDocuments(applicantId);
    const identity = rows.find((r) => r.document_type === "infection_protection_instruction");
    expect(identity).toBeDefined();
    expect(identity!.is_required).toBe(true);
    expect(identity!.document_id).toBeNull();
    expect(identity!.status).toBeNull();
  });

  test("non-blocking (optional) school/university certificates are still returned, marked not required", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    // school_certificate only seeds for current_status = 'school_student'.
    await saveValidEmployment(client, applicantId, { currentStatus: "school_student" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const rows = await getDocuments(applicantId);
    const schoolCert = rows.find((r) => r.document_type === "school_certificate");
    expect(schoolCert).toBeDefined();
    expect(schoolCert!.is_required).toBe(false);
  });

  test("an uploaded document is reflected with its status and filename", async () => {
    const applicantId = await euApplicantWithSeededRequirements();
    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction");
    const requirementId = reqs![0].id as string;
    const fixture = tinyPngFixture();

    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });

    const rows = await getDocuments(applicantId);
    const identity = rows.find((r) => r.document_type === "infection_protection_instruction" && r.document_id === prep.document_id);
    expect(identity).toBeDefined();
    expect(identity!.status).toBe("uploaded");
    expect(identity!.original_filename).toBe(fixture.filename);
    expect(identity!.uploaded_at).not.toBeNull();
  });

  test("a superseded (replaced) document is excluded — only the replacement is returned as current", async () => {
    const applicantId = await euApplicantWithSeededRequirements();
    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction");
    const requirementId = reqs![0].id as string;
    const fixture = tinyPngFixture();

    const original = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, original.storage_path);
    tracker.trackStoragePath(original.storage_path);
    await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: original.document_id });

    const replacement = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "replacement.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: original.document_id,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, replacement.storage_path);
    tracker.trackStoragePath(replacement.storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_replacement", {
        p_applicant_id: applicantId,
        p_new_document_id: replacement.document_id,
        p_replaced_document_id: original.document_id,
      }),
    );

    const rows = await getDocuments(applicantId);
    const identityRows = rows.filter((r) => r.document_type === "infection_protection_instruction");
    expect(identityRows).toHaveLength(1);
    expect(identityRows[0].document_id).toBe(replacement.document_id);
    expect(identityRows[0].original_filename).toBe("replacement.png");
  });

  test("never returns storage_path", async () => {
    const applicantId = await euApplicantWithSeededRequirements();

    const rows = await getDocuments(applicantId);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row)).not.toContain("storage_path");
    }
  });

  test("an unknown applicant id is rejected with P0002", async () => {
    const result = await client.rpc("office_get_applicant_documents", {
      p_applicant_id: ZERO_UUID,
      p_office_branch: "Mannheim",
    });
    expectRpcError(result, "P0002");
  });

  test("calling it repeatedly has no write side effect — requirement/document row counts never change", async () => {
    const applicantId = await euApplicantWithSeededRequirements();

    const before = await client
      .from("applicant_document_requirements")
      .select("id", { count: "exact", head: true })
      .eq("applicant_id", applicantId);

    await getDocuments(applicantId);
    await getDocuments(applicantId);
    await getDocuments(applicantId);

    const after = await client
      .from("applicant_document_requirements")
      .select("id", { count: "exact", head: true })
      .eq("applicant_id", applicantId);

    expect(after.count).toBe(before.count);
  });
});
