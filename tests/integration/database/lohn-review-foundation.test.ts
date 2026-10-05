import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import {
  createExportedApplicantForTest,
  deleteTestLohnUser,
  ensureTestLohnUser,
  generateSyntheticLohnEmail,
} from "../../helpers/lohn-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

// T1 (20261017110000_employment_v2_rpcs.sql): the Lohn read foundation —
// lohn_get_applicant_profile, internal_lohn_review_document_set and
// lohn_get_review_progress. Nothing here enforces anything: the existing
// Exportiert -> Erledigt -> Zuletzt -> Erledigt lifecycle is unchanged
// (lohn_complete_applicant_review / internal_lohn_review_states are not
// touched by this ticket), and these tests assert that too.
//
// Corrected business rule the helper models: only current, Office-verified,
// successfully exported versions are in the review set; only an UNCHECKED
// one requires a check. Zero documents, a Lohn-rejected version, and any
// pending / unverified / unexported replacement never block.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const DOC_A = "infection_protection_instruction";
const DOC_B = "residence_permit";
const REASON = "Das Dokument ist unleserlich.";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

type Progress = {
  total: number;
  accepted: number;
  grandfathered: number;
  unchecked: number;
  lohn_rejected_open: number;
  can_complete: boolean;
  blocking_reason: string | null;
};

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn review foundation (profile + review set + progress)", { timeout: 90_000 }, () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const otherEmail = generateSyntheticLohnEmail();
  const password = "Lohn-Test-Password-1!";
  let lohnUserId: string;
  let otherBranchUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password, fullName: "Lena Lohn" })).userId;
    otherBranchUserId = (await ensureTestLohnUser(client, { email: otherEmail, password, branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [ids],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await deleteTestLohnUser(client, otherEmail);
  });

  // ---------------------------------------------------------------- fixtures

  type Exported = { applicantId: string; docs: Record<string, string>; requirementIds: Record<string, string> };

  /** Submitted, 'exported' applicant whose two Office-verified documents were exported to Zvoove. */
  async function exportedApplicant(): Promise<Exported> {
    const created = await createExportedApplicantForTest(client, tracker, officeUserId);
    return { applicantId: created.applicantId, docs: created.documents, requirementIds: created.requirementIds };
  }

  /** The same applicant, but with NO exported document version at all (still a Lohn work item). */
  async function exportedApplicantWithoutExportedDocuments(): Promise<Exported> {
    const exported = await exportedApplicant();
    await dbPool.query(
      `delete from public.applicant_zvoove_document_exports
       where applicant_document_id in (select id from public.applicant_documents where applicant_id = $1)`,
      [exported.applicantId],
    );
    return exported;
  }

  async function progress(applicantId: string, userId = lohnUserId): Promise<Progress> {
    const rows = expectRpcSuccess(
      await client.rpc("lohn_get_review_progress", { p_lohn_user_id: userId, p_applicant_id: applicantId }),
    ) as Progress[];
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  const check = (applicantId: string, documentId: string, userId = lohnUserId) =>
    client.rpc("lohn_check_document", { p_lohn_user_id: userId, p_applicant_id: applicantId, p_document_id: documentId });

  const reject = (applicantId: string, documentId: string) =>
    client.rpc("lohn_reject_document_and_request_replacement", {
      p_lohn_user_id: lohnUserId,
      p_applicant_id: applicantId,
      p_document_id: documentId,
      p_rejection_reason: REASON,
    });

  const complete = (applicantId: string, seen: string[]) =>
    client.rpc("lohn_complete_applicant_review", {
      p_lohn_user_id: lohnUserId,
      p_applicant_id: applicantId,
      p_acknowledged_document_ids: seen,
    });

  async function stateOf(applicantId: string): Promise<string> {
    const rows = expectRpcSuccess(
      await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
    ) as Array<{ state: string }>;
    return rows[0].state;
  }

  async function exportDocuments(applicantId: string, documentIds: string[]) {
    const claim = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
        p_scope: "documents_only",
      }),
    ) as Array<{ export_claim_token: string }>;
    const token = claim[0].export_claim_token;
    for (const id of documentIds) {
      expectRpcSuccess(
        await client.rpc("zvoove_export_record_document_result", {
          p_claim_token: token,
          p_applicant_id: applicantId,
          p_applicant_document_id: id,
          p_sha256_checksum: "a".repeat(64),
          p_resolved_resource_type: "candidate",
          p_resolved_resource_id: "300000001",
          p_document_route: "GB",
          p_status: "success",
          p_error_code: null,
          p_error_http_status: null,
          p_zvoove_kontakt_id: 9,
          p_zvoove_contact_id: Math.floor(Math.random() * 1_000_000),
          p_zvoove_contact_db_id: 0,
        }),
      );
    }
    expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));
  }

  async function replaceDocument(applicantId: string, requirementId: string, replacedId: string): Promise<string> {
    const fixture = tinyPngFixture();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: replacedId,
      }),
    ) as Array<{ document_id: string; storage_path: string }>;
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_replacement", {
        p_applicant_id: applicantId,
        p_new_document_id: prep[0].document_id,
        p_replaced_document_id: replacedId,
      }),
    );
    return prep[0].document_id;
  }

  const officeVerify = async (applicantId: string, documentId: string) =>
    expectRpcSuccess(
      await client.rpc("office_verify_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );

  // ------------------------------------------------ review set / progress

  describe("lohn_get_review_progress — the corrected rule", () => {
    test("CASE A: zero current exported documents -> can_complete (no no_documents block)", async () => {
      const { applicantId } = await exportedApplicantWithoutExportedDocuments();
      expect(await progress(applicantId)).toEqual({
        total: 0,
        accepted: 0,
        grandfathered: 0,
        unchecked: 0,
        lohn_rejected_open: 0,
        can_complete: true,
        blocking_reason: null,
      });
    });

    test("CASE B: one unchecked current exported document -> blocked ('unchecked')", async () => {
      const { applicantId, docs } = await exportedApplicantWithoutExportedDocuments();
      await exportDocuments(applicantId, [docs[DOC_A]]);
      expect(await progress(applicantId)).toMatchObject({
        total: 1,
        accepted: 0,
        unchecked: 1,
        can_complete: false,
        blocking_reason: "unchecked",
      });
    });

    test("CASE D then C: with 2 of 2 documents, one unchecked blocks; all accepted allows", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expect(await progress(applicantId)).toMatchObject({ total: 2, unchecked: 2, can_complete: false, blocking_reason: "unchecked" });

      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expect(await progress(applicantId)).toMatchObject({
        total: 2,
        accepted: 1,
        unchecked: 1,
        can_complete: false,
        blocking_reason: "unchecked",
      });

      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expect(await progress(applicantId)).toEqual({
        total: 2,
        accepted: 2,
        grandfathered: 0,
        unchecked: 0,
        lohn_rejected_open: 0,
        can_complete: true,
        blocking_reason: null,
      });
    });

    test("CASE E: a Lohn-rejected current document does not by itself block (and is not counted as unchecked)", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expect(await progress(applicantId)).toEqual({
        total: 2,
        accepted: 1,
        grandfathered: 0,
        unchecked: 0,
        lohn_rejected_open: 1,
        can_complete: true,
        blocking_reason: null,
      });
    });

    test("a rejected document does not hide another unchecked one", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expect(await progress(applicantId)).toMatchObject({
        total: 2,
        unchecked: 1,
        lohn_rejected_open: 1,
        can_complete: false,
        blocking_reason: "unchecked",
      });
    });

    test("CASE F-H: reject X, replacement Y pending / unverified / verified-not-exported never blocks; exported Y blocks until accepted", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      const x = docs[DOC_A];
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, x));
      expect((await progress(applicantId)).can_complete).toBe(true); // F: Y not uploaded yet

      // Existing lifecycle: complete (Erledigt) with the rejection on record.
      expectRpcSuccess(await complete(applicantId, [docs[DOC_B], x]));
      expect(await stateOf(applicantId)).toBe("completed");

      const y = await replaceDocument(applicantId, requirementIds[DOC_A], x);
      // Y uploaded, not Office-verified: not in the set; X (superseded) is gone from it.
      let p = await progress(applicantId);
      expect(p).toMatchObject({ total: 1, can_complete: true, blocking_reason: null });
      expect(await stateOf(applicantId)).toBe("completed");

      // Y Office-verified but not exported: still not in the set.
      await officeVerify(applicantId, y);
      p = await progress(applicantId);
      expect(p).toMatchObject({ total: 1, can_complete: true });
      expect(await stateOf(applicantId)).toBe("completed");

      // G: Y successfully exported -> existing lifecycle: Zuletzt; Y is unchecked -> blocked.
      await exportDocuments(applicantId, [y]);
      expect(await stateOf(applicantId)).toBe("recent");
      p = await progress(applicantId);
      expect(p).toMatchObject({ total: 2, unchecked: 1, can_complete: false, blocking_reason: "unchecked" });

      // H: accepted -> can complete again, and the existing completion returns to Erledigt.
      expectRpcSuccess(await check(applicantId, y));
      expect(await progress(applicantId)).toMatchObject({ unchecked: 0, can_complete: true });
      expectRpcSuccess(await complete(applicantId, [y]));
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("grandfathered: versions acknowledged by an earlier completion need no check; a NEW version does", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      // Historical completion (as before the gate): acknowledges both versions without any check.
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]));
      expect(await progress(applicantId)).toEqual({
        total: 2,
        accepted: 0,
        grandfathered: 2,
        unchecked: 0,
        lohn_rejected_open: 0,
        can_complete: true,
        blocking_reason: null,
      });

      // Lohn rejects one grandfathered version: that is a decision (not unchecked, not grandfathered).
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expect(await progress(applicantId)).toMatchObject({ grandfathered: 1, lohn_rejected_open: 1, unchecked: 0, can_complete: true });

      // A new version must be checked.
      const y = await replaceDocument(applicantId, requirementIds[DOC_A], docs[DOC_A]);
      await officeVerify(applicantId, y);
      await exportDocuments(applicantId, [y]);
      expect(await progress(applicantId)).toMatchObject({ total: 2, grandfathered: 1, unchecked: 1, can_complete: false });
      expectRpcSuccess(await check(applicantId, y));
      expect(await progress(applicantId)).toMatchObject({ total: 2, grandfathered: 1, accepted: 1, unchecked: 0, can_complete: true });
    });

    test("an accepted version stays accepted after an earlier completion acknowledged it (accepted wins over grandfathered)", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]));
      expect(await progress(applicantId)).toMatchObject({ total: 2, accepted: 1, grandfathered: 1, unchecked: 0 });
    });
  });

  describe("internal_lohn_review_document_set", () => {
    type SetRow = { document_id: string; document_type: string; decision: string | null; is_acknowledged: boolean; state: string };
    const setOf = async (applicantId: string): Promise<SetRow[]> =>
      (
        await dbPool.query(
          "select document_id, document_type, decision, is_acknowledged, state from public.internal_lohn_review_document_set($1) order by document_type",
          [applicantId],
        )
      ).rows as SetRow[];

    test("contains exactly the current, verified, successfully exported versions, with their states", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      const rows = await setOf(applicantId);
      expect(rows).toEqual([
        { document_id: docs[DOC_A], document_type: DOC_A, decision: null, is_acknowledged: false, state: "unchecked" },
        { document_id: docs[DOC_B], document_type: DOC_B, decision: "accepted", is_acknowledged: false, state: "accepted" },
      ]);
    });

    test("verified-but-not-exported, unverified, superseded and non-exported (failed) versions are not in the set", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      const y = await replaceDocument(applicantId, requirementIds[DOC_A], docs[DOC_A]);
      expect((await setOf(applicantId)).map((r) => r.document_id)).toEqual([docs[DOC_B]]); // X superseded, Y unverified
      await officeVerify(applicantId, y);
      expect((await setOf(applicantId)).map((r) => r.document_id)).toEqual([docs[DOC_B]]); // Y verified, not exported

      // A failed (non-success) export attempt does not count as exported either.
      await dbPool.query(
        `update public.applicant_zvoove_document_exports set status = 'failed', error_code = 'test'
          where applicant_document_id = $1`,
        [docs[DOC_B]],
      );
      expect(await setOf(applicantId)).toEqual([]);
    });

    test("is not executable by anyone but the owner (internal helper)", async () => {
      const { rows } = await dbPool.query(
        `select has_function_privilege('service_role', 'public.internal_lohn_review_document_set(uuid)', 'EXECUTE') as svc,
                has_function_privilege('anon', 'public.internal_lohn_review_document_set(uuid)', 'EXECUTE') as anon,
                has_function_privilege('authenticated', 'public.internal_lohn_review_document_set(uuid)', 'EXECUTE') as auth`,
      );
      expect(rows[0]).toEqual({ svc: false, anon: false, auth: false });
    });
  });

  // ------------------------------------------------- authorization

  describe("authorization (branch derived in the database)", () => {
    test("progress: another branch's Lohn user and a nonexistent applicant are both P0002; a non-Lohn id is 42501", async () => {
      const { applicantId } = await exportedApplicant();
      expectRpcError(
        await client.rpc("lohn_get_review_progress", { p_lohn_user_id: otherBranchUserId, p_applicant_id: applicantId }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("lohn_get_review_progress", { p_lohn_user_id: lohnUserId, p_applicant_id: ZERO_UUID }),
        "P0002",
      );
      expectPermissionDenied(
        await client.rpc("lohn_get_review_progress", { p_lohn_user_id: officeUserId, p_applicant_id: applicantId }),
      );
      expectPermissionDenied(
        await client.rpc("lohn_get_review_progress", { p_lohn_user_id: null, p_applicant_id: applicantId }),
      );
    });

    test("progress and profile: an applicant that is not (yet) a Lohn work item is P0002", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcError(await client.rpc("lohn_get_review_progress", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }), "P0002");
      expectRpcError(await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }), "P0002");
    });

    test("anon and authenticated cannot execute the new Lohn RPCs", async () => {
      const { applicantId } = await exportedApplicant();
      const args = { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId };
      const anon = createTestAnonClient();
      expectPermissionDenied(await anon.rpc("lohn_get_review_progress", args));
      expectPermissionDenied(await anon.rpc("lohn_get_applicant_profile", args));
      await anon.auth.signInWithPassword({ email: lohnEmail, password });
      expectPermissionDenied(await anon.rpc("lohn_get_review_progress", args));
      expectPermissionDenied(await anon.rpc("lohn_get_applicant_profile", args));
      await anon.auth.signOut();
    });
  });

  // --------------------------------------------- lohn_get_applicant_profile

  describe("lohn_get_applicant_profile", () => {
    type ProfileRow = Record<string, unknown>;

    async function seedProfile(applicantId: string, to: string) {
      await dbPool.query(
        `update public.applicant_profiles set
           tax_id = '12345678903',
           social_security_number = '12010180A123',
           current_status = 'working_student',
           current_employer_name = 'Werk GmbH',
           current_employment_type = null,
           had_temp_agency_employment_18m = true,
           prior_agency_employer_name = 'ZA AG',
           prior_agency_client_name = 'Kunde GmbH',
           prior_agency_from = ($2::date - 20),
           prior_agency_to = $2::date,
           had_short_term_employment_this_year = true,
           short_term_employment_days = 11,
           short_term_employment_year = extract(year from $2::date)
         where applicant_id = $1`,
        [applicantId, to],
      );
    }

    test("an authorized same-branch Lohn user receives the full Steuer-ID and SV-Nr and the planned data groups", async () => {
      const { applicantId } = await exportedApplicant();
      const { rows } = await dbPool.query("select public.internal_berlin_today()::text as d");
      await seedProfile(applicantId, rows[0].d);

      const result = expectRpcSuccess(
        await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as ProfileRow[];
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        applicant_id: applicantId,
        tax_id: "12345678903", // full value, not masked
        social_security_number: "12010180A123", // full value
        is_eu_citizen: false,
        residence_permit_valid_until: "2030-01-01",
        work_permit_valid_until: "2030-01-01",
        current_status: "working_student",
        current_employer_name: "Werk GmbH",
        current_employment_type: null,
        had_temp_agency_employment_18m: true,
        prior_agency_employer_name: "ZA AG",
        prior_agency_client_name: "Kunde GmbH",
        had_short_term_employment_this_year: true,
        short_term_employment_days: 11,
      });
      expect(result[0]).toHaveProperty("insurance_type");
      expect(result[0]).toHaveProperty("insurance_status");
      expect(result[0]).toHaveProperty("provider_name");
      expect(result[0]).toHaveProperty("has_secondary_employment");
    });

    test("exposes only the planned fields (no name, address, IBAN or contact data)", async () => {
      const { applicantId } = await exportedApplicant();
      const result = expectRpcSuccess(
        await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as ProfileRow[];
      for (const forbidden of ["first_name", "last_name", "iban", "account_holder", "street", "email", "contact_phone", "date_of_birth"]) {
        expect(result[0]).not.toHaveProperty(forbidden);
      }
    });

    test("an old applicant (new columns NULL) is returned with NULLs", async () => {
      const { applicantId } = await exportedApplicant();
      const result = expectRpcSuccess(
        await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as ProfileRow[];
      expect(result[0].current_employer_name).toBeNull();
      expect(result[0].had_temp_agency_employment_18m).toBeNull();
      expect(result[0].short_term_employment_year).toBeNull();
    });

    test("cross-branch is P0002, a non-Lohn caller is 42501, and an unknown applicant is P0002", async () => {
      const { applicantId } = await exportedApplicant();
      expectRpcError(
        await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: otherBranchUserId, p_applicant_id: applicantId }),
        "P0002",
      );
      expectPermissionDenied(
        await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: officeUserId, p_applicant_id: applicantId }),
      );
      expectRpcError(await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: lohnUserId, p_applicant_id: ZERO_UUID }), "P0002");
    });
  });
});
