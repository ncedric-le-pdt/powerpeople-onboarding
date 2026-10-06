import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile, verifyRequiredDocumentsForTest } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const CHECKSUM = "c".repeat(64);
const FUNCTION_SIGNATURE = "public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text)";
const NOTE = "Zvoove GET confirmed: GB Kontakt has no file; original create rejected with HTTP 400 (ContactOperatorId).";

type DocumentExportRow = {
  id: string;
  status: string;
  error_code: string | null;
  error_http_status: number | null;
  resolved_at: Date;
  zvoove_kontakt_id: number | null;
  zvoove_contact_id: number | null;
  zvoove_contact_db_id: number | null;
  sha256_checksum: string;
  document_route: string;
  reconciliation_resolved_at: Date | null;
  reconciliation_resolved_by: string | null;
  reconciliation_note: string | null;
};

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove_resolve_document_export_reconciliation (P0-C)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    // applicant_zvoove_document_exports' foreign keys are ON DELETE
    // RESTRICT (durable evidence) — clear this file's own rows first.
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [applicantIds],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function linkedApplicant(): Promise<{ applicantId: string; documentId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: `reconciliation-test-${Date.now()}-${randomUUID()}`,
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    const { data: doc } = await client
      .from("applicant_documents")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction")
      .single();
    return { applicantId, documentId: doc!.id };
  }

  async function acquireClaim(applicantId: string): Promise<string> {
    // A full export moves the applicant to exported (even with a document
    // outstanding); every later document retry is a documents_only claim.
    const { data: workflow } = await client.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
        p_scope: workflow!.status === "exported" ? "documents_only" : "full",
      }),
    ) as Array<Record<string, unknown>>;
    return claimed[0].export_claim_token as string;
  }

  function recordDocument(params: {
    claimToken: string;
    applicantId: string;
    documentId: string;
    status: "success" | "failed" | "reconciliation_required";
    route: string;
    kontaktId?: number | null;
    contactId?: number | null;
    contactDbId?: number | null;
  }) {
    const isSuccess = params.status === "success";
    return client.rpc("zvoove_export_record_document_result", {
      p_claim_token: params.claimToken,
      p_applicant_id: params.applicantId,
      p_applicant_document_id: params.documentId,
      p_sha256_checksum: CHECKSUM,
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: "300000001",
      p_document_route: params.route,
      p_status: params.status,
      p_error_code: isSuccess ? null : "unexpected_status",
      p_error_http_status: isSuccess ? null : 400,
      p_zvoove_kontakt_id: params.kontaktId ?? null,
      p_zvoove_contact_id: params.contactId ?? null,
      p_zvoove_contact_db_id: params.contactDbId ?? null,
    });
  }

  async function finalize(claimToken: string) {
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: claimToken,
        p_status: "partial_success",
        p_error_code: null,
        p_attempted_fields: [],
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
      }),
    );
  }

  /** One settled document-export row under an already-finalized attempt (claim released). */
  async function settledRow(
    status: "success" | "failed" | "reconciliation_required",
    ids: { kontaktId?: number; contactId?: number; contactDbId?: number } = {},
  ): Promise<{ applicantId: string; documentId: string; rowId: string }> {
    const { applicantId, documentId } = await linkedApplicant();
    const claimToken = await acquireClaim(applicantId);
    const recorded = expectRpcSuccess(
      await recordDocument({
        claimToken,
        applicantId,
        documentId,
        status,
        route: "GB",
        ...(status === "success" ? { kontaktId: 2, contactId: 5, contactDbId: 0 } : {}),
        ...ids,
      }),
    ) as { id: string }[];
    await finalize(claimToken);
    return { applicantId, documentId, rowId: recorded[0].id };
  }

  function resolve(rowId: string, resolvedBy: string | null = officeUserId, note: string | null = NOTE) {
    return client.rpc("zvoove_resolve_document_export_reconciliation", {
      p_document_export_id: rowId,
      p_resolved_by: resolvedBy,
      p_note: note,
    });
  }

  async function getRow(rowId: string): Promise<DocumentExportRow> {
    const { rows } = await dbPool.query<DocumentExportRow>(
      `select id, status, error_code, error_http_status, resolved_at, zvoove_kontakt_id, zvoove_contact_id,
              zvoove_contact_db_id, sha256_checksum, document_route,
              reconciliation_resolved_at, reconciliation_resolved_by, reconciliation_note
       from public.applicant_zvoove_document_exports where id = $1`,
      [rowId],
    );
    return rows[0];
  }

  describe("valid transition", () => {
    test("reconciliation_required -> failed, recording resolver, timestamp and note while preserving the original error", async () => {
      const { rowId } = await settledRow("reconciliation_required");
      const before = await getRow(rowId);

      const result = expectRpcSuccess(await resolve(rowId, officeUserId, `  ${NOTE}  `)) as Record<string, unknown>[];

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ id: rowId, status: "failed", error_code: "unexpected_status", error_http_status: 400 });

      const after = await getRow(rowId);
      expect(after.status).toBe("failed");
      expect(after.reconciliation_resolved_by).toBe(officeUserId);
      expect(after.reconciliation_note).toBe(NOTE);
      expect(after.reconciliation_resolved_at).not.toBeNull();
      // Original error information and identity are untouched.
      expect(after.error_code).toBe(before.error_code);
      expect(after.error_http_status).toBe(before.error_http_status);
      expect(after.resolved_at.toISOString()).toBe(before.resolved_at.toISOString());
      expect(after.sha256_checksum).toBe(before.sha256_checksum);
      expect(after.document_route).toBe(before.document_route);
      expect(after.zvoove_kontakt_id).toBeNull();
      expect(after.zvoove_contact_id).toBeNull();
      expect(after.zvoove_contact_db_id).toBeNull();
    });

    test("resolution releases exactly that document/target/route for a normal retry", async () => {
      const { applicantId, documentId, rowId } = await settledRow("reconciliation_required");

      // Before resolution, the settled-identity unique index blocks a new settled row for the same key.
      const blockedClaim = await acquireClaim(applicantId);
      const blocked = await recordDocument({ claimToken: blockedClaim, applicantId, documentId, status: "success", route: "GB", kontaktId: 2, contactId: 5, contactDbId: 0 });
      expect(blocked.error?.code).toBe("23505");
      await finalize(blockedClaim);

      expectRpcSuccess(await resolve(rowId));

      const retryClaim = await acquireClaim(applicantId);
      const retried = expectRpcSuccess(
        await recordDocument({ claimToken: retryClaim, applicantId, documentId, status: "success", route: "GB", kontaktId: 2, contactId: 5, contactDbId: 0 }),
      ) as { status: string }[];
      expect(retried[0].status).toBe("success");
      await finalize(retryClaim);

      // The resolved historical row is still there, unchanged by the retry.
      expect((await getRow(rowId)).status).toBe("failed");
    });

    test("only the targeted row changes — another reconciliation_required row of the same applicant stays blocked", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const claimToken = await acquireClaim(applicantId);
      const gb = expectRpcSuccess(await recordDocument({ claimToken, applicantId, documentId, status: "reconciliation_required", route: "GB" })) as { id: string }[];
      const ae = expectRpcSuccess(await recordDocument({ claimToken, applicantId, documentId, status: "reconciliation_required", route: "AE" })) as { id: string }[];
      await finalize(claimToken);

      expectRpcSuccess(await resolve(gb[0].id));

      expect((await getRow(gb[0].id)).status).toBe("failed");
      const untouched = await getRow(ae[0].id);
      expect(untouched.status).toBe("reconciliation_required");
      expect(untouched.reconciliation_resolved_at).toBeNull();
      expect(untouched.reconciliation_note).toBeNull();
    });
  });

  describe("rejected transitions (nothing changes)", () => {
    test.each(["success", "failed"] as const)("a %s row is rejected with P0003", async (status) => {
      const { rowId } = await settledRow(status);
      const before = await getRow(rowId);

      expectRpcError(await resolve(rowId), "P0003");

      expect(await getRow(rowId)).toEqual(before);
    });

    test("an already-resolved row is rejected with P0003 and its audit fields are not overwritten", async () => {
      const { rowId } = await settledRow("reconciliation_required");
      expectRpcSuccess(await resolve(rowId));
      const firstResolution = await getRow(rowId);

      expectRpcError(await resolve(rowId, officeUserId, "a second, different note"), "P0003");

      expect(await getRow(rowId)).toEqual(firstResolution);
    });

    test("a row whose applicant has an active export claim is rejected with P0003", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const claimToken = await acquireClaim(applicantId);
      const recorded = expectRpcSuccess(await recordDocument({ claimToken, applicantId, documentId, status: "reconciliation_required", route: "GB" })) as { id: string }[];
      const before = await getRow(recorded[0].id);

      expectRpcError(await resolve(recorded[0].id), "P0003");
      expect(await getRow(recorded[0].id)).toEqual(before);

      // Once the claim is released, the same row can be resolved.
      await finalize(claimToken);
      expectRpcSuccess(await resolve(recorded[0].id));
    });

    test.each([
      ["Kontakt id", { kontaktId: 1 }],
      ["contact id", { contactId: 5 }],
      ["contact db id", { contactDbId: 0 }],
    ])("a row carrying a Zvoove %s is rejected with P0003", async (_label, ids) => {
      const { rowId } = await settledRow("reconciliation_required", ids);
      const before = await getRow(rowId);

      expectRpcError(await resolve(rowId), "P0003");

      expect(await getRow(rowId)).toEqual(before);
    });

    test("a nonexistent id is rejected with P0002 and changes nothing", async () => {
      const { rowId } = await settledRow("reconciliation_required");
      const before = await getRow(rowId);

      expectRpcError(await resolve(randomUUID()), "P0002");

      expect(await getRow(rowId)).toEqual(before);
    });

    test.each([
      ["a null note", null],
      ["a blank note", "   "],
      ["a note over 1000 characters", "x".repeat(1001)],
    ])("%s is rejected with P0004", async (_label, note) => {
      const { rowId } = await settledRow("reconciliation_required");

      expectRpcError(await resolve(rowId, officeUserId, note), "P0004");

      expect((await getRow(rowId)).status).toBe("reconciliation_required");
    });

    test("a resolver that is not an Office user is rejected with P0004", async () => {
      const { rowId } = await settledRow("reconciliation_required");

      expectRpcError(await resolve(rowId, randomUUID()), "P0004");
      expectRpcError(await resolve(rowId, null), "P0004");

      expect((await getRow(rowId)).status).toBe("reconciliation_required");
    });
  });

  describe("schema guard", () => {
    test("audit fields cannot be set on a row that is not failed", async () => {
      const { rowId } = await settledRow("reconciliation_required");

      await expect(
        dbPool.query(
          `update public.applicant_zvoove_document_exports
           set reconciliation_resolved_at = now(), reconciliation_note = 'x'
           where id = $1`,
          [rowId],
        ),
      ).rejects.toThrow(/reconciliation_audit_check/);
    });
  });

  describe("hardening", () => {
    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', '${FUNCTION_SIGNATURE}', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
      const { rows } = await dbPool.query(
        `select has_function_privilege('service_role', '${FUNCTION_SIGNATURE}', 'EXECUTE') as has_execute`,
      );
      expect(rows[0].has_execute).toBe(true);
    });

    test("SECURITY DEFINER with an empty, pinned search_path", async () => {
      const { rows } = await dbPool.query(
        `select prosecdef, proconfig from pg_proc where oid = '${FUNCTION_SIGNATURE}'::regprocedure`,
      );
      expect(rows[0].prosecdef).toBe(true);
      expect(rows[0].proconfig).toEqual(['search_path=""']);
    });
  });
});
