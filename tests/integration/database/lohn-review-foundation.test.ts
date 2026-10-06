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
// lohn_get_review_progress — and T5 (20261018090000_lohn_completion_review_gate.sql),
// which makes lohn_complete_applicant_review enforce that rule (P0007,
// hint 'unchecked_documents') and aligns the "new review work" count of
// internal_lohn_review_states with the review set.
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

  /**
   * A completion exactly as written BEFORE the T5 gate existed: the audit row
   * plus acknowledgements, with no Lohn decision. Used to model historical
   * (grandfathered) data, which the gated RPC can no longer produce.
   */
  async function legacyComplete(applicantId: string, documentIds: string[]) {
    const { rows } = await dbPool.query(
      "insert into public.lohn_review_completions (applicant_id, completed_by, branch) values ($1, $2, 'Mannheim') returning id",
      [applicantId, lohnUserId],
    );
    for (const id of documentIds) {
      await dbPool.query(
        "insert into public.lohn_acknowledged_documents (applicant_document_id, applicant_id, completion_id) values ($1, $2, $3)",
        [id, applicantId, rows[0].id],
      );
    }
  }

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

  /**
   * The applicant's replacement upload (status 'uploaded') for a requirement
   * whose previous version is already superseded. Inserted directly: the
   * applicant upload RPCs additionally need an open Office request, which is
   * irrelevant to what the state alignment test proves.
   */
  async function replaceDocumentAfterSupersede(applicantId: string, requirementId: string, documentType: string): Promise<string> {
    const { rows } = await dbPool.query(
      `insert into public.applicant_documents
         (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status)
       values ($1, $2, $3, 'test-t5/' || gen_random_uuid()::text, 'ersatz.png', 'image/png', 1, 'uploaded')
       returning id`,
      [applicantId, requirementId, documentType],
    );
    return rows[0].id as string;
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
      expect(expectRpcSuccess(await complete(applicantId, [docs[DOC_B], x])) as Array<{ changed: boolean }>).toEqual([
        expect.objectContaining({ changed: false }),
      ]);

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
      expectRpcError(await complete(applicantId, [y]), "P0007"); // the gate agrees with the progress

      // H: accepted -> can complete again, and the existing completion returns to Erledigt.
      expectRpcSuccess(await check(applicantId, y));
      expect(await progress(applicantId)).toMatchObject({ unchecked: 0, can_complete: true });
      expectRpcSuccess(await complete(applicantId, [y]));
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("grandfathered: versions acknowledged by an earlier completion need no check; a NEW version does", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      // Historical completion (as before the gate): acknowledges both versions without any check.
      await legacyComplete(applicantId, [docs[DOC_A], docs[DOC_B]]);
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
      await legacyComplete(applicantId, [docs[DOC_A], docs[DOC_B]]);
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

  describe("lohn_complete_applicant_review — the T5 gate (only 'unchecked' blocks)", () => {
    const completionCount = async (applicantId: string) =>
      (await dbPool.query("select 1 from public.lohn_review_completions where applicant_id = $1", [applicantId])).rowCount;
    const acknowledged = async (documentId: string) =>
      ((await dbPool.query("select 1 from public.lohn_acknowledged_documents where applicant_document_id = $1", [documentId])).rowCount ?? 0) > 0;
    const newCount = async (applicantId: string) =>
      (
        expectRpcSuccess(
          await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
        ) as Array<{ new_document_count: number }>
      )[0].new_document_count;
    const changedOf = (result: Parameters<typeof expectRpcSuccess>[0]) =>
      (expectRpcSuccess(result) as Array<{ changed: boolean }>)[0].changed;

    test("A: zero exported documents, never completed -> completion succeeds (no minimum-document rule)", async () => {
      const { applicantId } = await exportedApplicantWithoutExportedDocuments();
      expect(changedOf(await complete(applicantId, []))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("B: a current unchecked exported document blocks with P0007 / unchecked_documents, writes nothing", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const result = await complete(applicantId, [docs[DOC_A], docs[DOC_B]]); // the page even saw both
      expectRpcError(result, "P0007");
      expect(result.error?.hint).toBe("unchecked_documents");
      expect(await completionCount(applicantId)).toBe(0);
      expect(await acknowledged(docs[DOC_A])).toBe(false);
      expect(await stateOf(applicantId)).toBe("exported");
    });

    test("a partly reviewed set still blocks until the last unchecked item is reviewed", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expectRpcError(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]), "P0007");
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expect(changedOf(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]))).toBe(true);
    });

    test("C: accepted current documents -> completion succeeds and acknowledges what the page saw", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expect(changedOf(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]))).toBe(true);
      expect(await acknowledged(docs[DOC_A])).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("D: a Lohn-rejected current document counts as reviewed -> completion succeeds", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expect(changedOf(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("E: grandfathered (acknowledged historical) versions need no new decision", async () => {
      const { applicantId, docs } = await exportedApplicant();
      await legacyComplete(applicantId, [docs[DOC_A], docs[DOC_B]]);
      expect(await progress(applicantId)).toMatchObject({ grandfathered: 2, unchecked: 0, can_complete: true });
      expect(changedOf(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]))).toBe(false); // nothing new; no retroactive review
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("F: previously completed, no new review work -> repeated completion stays an idempotent no-op", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      const first = (expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]])) as Array<{ completion_id: string }>)[0];
      const again = (expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]])) as Array<{ completion_id: string; changed: boolean }>)[0];
      expect(again).toEqual({ completion_id: first.completion_id, changed: false });
      expect(await completionCount(applicantId)).toBe(1);
    });

    test("the gate runs before the idempotent shortcut: a completed applicant with new unchecked work is refused, not echoed", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]));
      const y = await replaceDocument(applicantId, requirementIds[DOC_A], docs[DOC_A]);
      await officeVerify(applicantId, y);
      await exportDocuments(applicantId, [y]);
      expectRpcError(await complete(applicantId, []), "P0007");
      expectRpcError(await complete(applicantId, [y]), "P0007");
    });

    test("G/H: completed, then an exported unchecked replacement blocks until it is ACCEPTED", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]));
      expect(await stateOf(applicantId)).toBe("completed");

      const y = await replaceDocument(applicantId, requirementIds[DOC_A], docs[DOC_A]);
      await officeVerify(applicantId, y);
      await exportDocuments(applicantId, [y]);
      expect(await stateOf(applicantId)).toBe("recent");
      expectRpcError(await complete(applicantId, [y]), "P0007");

      expectRpcSuccess(await check(applicantId, y));
      expect(changedOf(await complete(applicantId, [y]))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("I: the same replacement REJECTED also satisfies its review item", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]));

      const y = await replaceDocument(applicantId, requirementIds[DOC_A], docs[DOC_A]);
      await officeVerify(applicantId, y);
      await exportDocuments(applicantId, [y]);
      expectRpcError(await complete(applicantId, [y]), "P0007");

      expectRpcSuccess(await reject(applicantId, y));
      expect(changedOf(await complete(applicantId, [y]))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("a pending replacement never blocks: absent, uploaded-unverified and verified-not-exported all complete", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_A]));
      // X rejected, no replacement yet.
      const rejectedOnly = await exportedApplicant();
      expectRpcSuccess(await check(rejectedOnly.applicantId, rejectedOnly.docs[DOC_B]));
      expectRpcSuccess(await reject(rejectedOnly.applicantId, rejectedOnly.docs[DOC_A]));
      expect(changedOf(await complete(rejectedOnly.applicantId, [rejectedOnly.docs[DOC_A], rejectedOnly.docs[DOC_B]]))).toBe(true);

      // Replacement uploaded but not Office-verified.
      const y = await replaceDocument(applicantId, requirementIds[DOC_A], docs[DOC_A]);
      expect(changedOf(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]))).toBe(true);
      // Verified by Office, not exported yet: still no review work, still completed.
      await officeVerify(applicantId, y);
      expect(changedOf(await complete(applicantId, []))).toBe(false);
      expect(await stateOf(applicantId)).toBe("completed");
      // Only a successful export makes it work.
      await exportDocuments(applicantId, [y]);
      expectRpcError(await complete(applicantId, [y]), "P0007");
    });

    test("stale page: a document exported after the page loaded is never silently absorbed", async () => {
      const { applicantId, docs } = await exportedApplicantWithoutExportedDocuments();
      await exportDocuments(applicantId, [docs[DOC_A]]);
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      const snapshot = [docs[DOC_A]]; // what the old page knows

      await exportDocuments(applicantId, [docs[DOC_B]]); // B appears after page load, unchecked
      expectRpcError(await complete(applicantId, snapshot), "P0007");
      expect(await acknowledged(docs[DOC_B])).toBe(false);
      expect(await completionCount(applicantId)).toBe(0);

      // B is reviewed elsewhere, but the old page still cannot swallow it:
      // A is acknowledged, B stays genuine new work for a fresh page.
      expectRpcSuccess(await check(applicantId, docs[DOC_B]));
      expect(changedOf(await complete(applicantId, snapshot))).toBe(true);
      expect(await acknowledged(docs[DOC_A])).toBe(true);
      expect(await acknowledged(docs[DOC_B])).toBe(false);
      expect(await stateOf(applicantId)).toBe("recent");
      expect(await newCount(applicantId)).toBe(1);

      expect(changedOf(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("zero documents, completed, then a later document export returns the applicant to Zuletzt and it must be reviewed", async () => {
      const { applicantId, docs } = await exportedApplicantWithoutExportedDocuments();
      expect(changedOf(await complete(applicantId, []))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");

      await exportDocuments(applicantId, [docs[DOC_A]]);
      expect(await stateOf(applicantId)).toBe("recent");
      expect(await newCount(applicantId)).toBe(1);
      expectRpcError(await complete(applicantId, [docs[DOC_A]]), "P0007");

      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expect(changedOf(await complete(applicantId, [docs[DOC_A]]))).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
    });
  });

  describe("internal_lohn_review_states — new review work is a subset of the review set", () => {
    const review = async (applicantId: string) =>
      (
        expectRpcSuccess(
          await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
        ) as Array<{ state: string; new_document_count: number }>
      )[0];

    test("an exported but unacknowledged version that was superseded leaves no phantom Zuletzt / new-document count", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicantWithoutExportedDocuments();
      expectRpcSuccess(await complete(applicantId, []));
      await exportDocuments(applicantId, [docs[DOC_A]]); // X exported, not acknowledged
      expect(await review(applicantId)).toMatchObject({ state: "recent", new_document_count: 1 });

      // X stops being current before Lohn completes (no replacement is exported yet).
      await dbPool.query("update public.applicant_documents set status = 'superseded' where id = $1", [docs[DOC_A]]);
      expect(await progress(applicantId)).toMatchObject({ total: 0, unchecked: 0, can_complete: true });
      expect(await review(applicantId)).toMatchObject({ state: "completed", new_document_count: 0 });

      // The replacement Y becoming verified + successfully exported is genuine new work.
      const y = await replaceDocumentAfterSupersede(applicantId, requirementIds[DOC_A], DOC_A);
      await officeVerify(applicantId, y);
      expect(await review(applicantId)).toMatchObject({ state: "completed", new_document_count: 0 });
      await exportDocuments(applicantId, [y]);
      expect(await review(applicantId)).toMatchObject({ state: "recent", new_document_count: 1 });
      expect(await progress(applicantId)).toMatchObject({ total: 1, unchecked: 1, can_complete: false });
    });

    test("new_count matrix: exactly the unacknowledged, undecided-or-accepted, current verified successfully exported versions are new work", async () => {
      const { applicantId, docs } = await exportedApplicantWithoutExportedDocuments();
      const [a, b] = [docs[DOC_A], docs[DOC_B]];
      const count = async () => (await review(applicantId)).new_document_count;
      expectRpcSuccess(await complete(applicantId, [])); // zero documents: a completion exists

      expect(await count()).toBe(0); // verified but never successfully exported
      await exportDocuments(applicantId, [a]);
      expect(await count()).toBe(1); // verified + exported + unacknowledged
      expectRpcSuccess(await check(applicantId, a));
      expect(await count()).toBe(1); // accepted but not yet acknowledged: still waits for a page that has seen it
      await legacyComplete(applicantId, [a]);
      expect(await count()).toBe(0); // acknowledged
      await dbPool.query("delete from public.lohn_acknowledged_documents where applicant_document_id = $1", [a]);
      expect(await count()).toBe(1);
      expectRpcSuccess(await reject(applicantId, a));
      expect(await count()).toBe(0); // Lohn-rejected: a decision, not new work

      await exportDocuments(applicantId, [b]);
      expect(await count()).toBe(1);
      for (const status of ["superseded", "rejected", "uploaded"]) {
        await dbPool.query("update public.applicant_documents set status = $2 where id = $1", [b, status]);
        expect(await count(), status).toBe(0);
      }
      await dbPool.query("update public.applicant_documents set status = 'verified' where id = $1", [b]);
      expect(await count()).toBe(1);
      await dbPool.query("update public.applicant_documents set document_type = 'identity_document' where id = $1", [b]);
      expect(await count()).toBe(0); // retired type
    });

    test("F: a Lohn-rejected new version returns the completed applicant to Erledigt by itself; a fresh page may still acknowledge it", async () => {
      const { applicantId, docs } = await exportedApplicantWithoutExportedDocuments();
      await exportDocuments(applicantId, [docs[DOC_A]]);
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A]]));
      await exportDocuments(applicantId, [docs[DOC_B]]);
      expect(await review(applicantId)).toMatchObject({ state: "recent", new_document_count: 1 });
      expectRpcError(await complete(applicantId, [docs[DOC_A]]), "P0007");

      expectRpcSuccess(await reject(applicantId, docs[DOC_B]));
      // The rejection is the review decision: no new work remains, so the state is Erledigt again.
      expect(await review(applicantId)).toMatchObject({ state: "completed", new_document_count: 0 });
      expect(await progress(applicantId)).toMatchObject({ total: 2, accepted: 1, lohn_rejected_open: 1, unchecked: 0, can_complete: true });
      // A stale page changes nothing; a fresh page that has seen B records a completion (harmless, never required).
      expect((expectRpcSuccess(await complete(applicantId, [docs[DOC_A]])) as Array<{ changed: boolean }>)[0].changed).toBe(false);
      expect((expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]])) as Array<{ changed: boolean }>)[0].changed).toBe(true);
      expect(await review(applicantId)).toMatchObject({ state: "completed", new_document_count: 0 });
    });

    test("unchanged semantics: accepted-and-acknowledged, and Lohn-rejected versions create no new work", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcSuccess(await check(applicantId, docs[DOC_A]));
      expectRpcSuccess(await reject(applicantId, docs[DOC_B]));
      expectRpcSuccess(await complete(applicantId, [docs[DOC_A], docs[DOC_B]]));
      expect(await review(applicantId)).toMatchObject({ state: "completed", new_document_count: 0 });
    });
  });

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

    test("the gated completion keeps its authorization: other branch / unknown applicant P0002, non-Lohn id 42501, nothing written", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const as = (userId: string, applicant = applicantId) =>
        client.rpc("lohn_complete_applicant_review", {
          p_lohn_user_id: userId,
          p_applicant_id: applicant,
          p_acknowledged_document_ids: [docs[DOC_A]],
        });
      expectRpcError(await as(otherBranchUserId), "P0002");
      expectRpcError(await as(lohnUserId, ZERO_UUID), "P0002");
      expectRpcError(await as(officeUserId), "42501");
      // Authorization is decided before the gate: a same-branch user gets the gate, not P0002.
      expectRpcError(await as(lohnUserId), "P0007");
      const { rows } = await dbPool.query("select 1 from public.lohn_review_completions where applicant_id = $1", [applicantId]);
      expect(rows).toHaveLength(0);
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
      // The fixture applicant must now pass the T6 employment gate, so it
      // carries T2 answers. Model the historical (pre-T2) applicant the old
      // submission RPC produced by clearing exactly those columns.
      await dbPool.query(
        `update public.applicant_profiles
            set current_employer_name = null, current_employment_type = null,
                had_temp_agency_employment_18m = null, prior_agency_employer_name = null,
                prior_agency_from = null, prior_agency_to = null, prior_agency_client_name = null,
                had_short_term_employment_this_year = null, short_term_employment_days = null,
                short_term_employment_year = null
          where applicant_id = $1`,
        [applicantId],
      );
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
