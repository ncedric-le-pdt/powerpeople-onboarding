import { randomUUID } from "node:crypto";
import { afterEach, afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile, verifyRequiredDocumentsForTest } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

function personalnummer(): string {
  return `zvoove-doc-export-test-${Date.now()}-${randomUUID()}`;
}

const VALID_SHA256 = "a".repeat(64);

describe.skipIf(!hasIsolatedTestEnvironment)("Zvoove outbound document export — database foundation (T11)", () => {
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
    // applicant_zvoove_document_exports is durable evidence (Ticket T11
    // pre-commit review) — both its foreign keys are ON DELETE RESTRICT,
    // not CASCADE, so tracker.cleanup()'s own `delete from applicants`
    // would otherwise fail with a foreign-key violation for every test
    // in this file that recorded a document-export row. Test-only:
    // explicitly clears this ticket's own rows first, exactly the kind
    // of deliberate human/test cleanup step the RESTRICT is designed to
    // require before real evidence could ever be discarded.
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

  async function exportReadyLinkedApplicant(branch: Branch = "Mannheim"): Promise<{ applicantId: string; requiredDocumentId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker, branch);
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
        p_office_branch: branch,
      }),
    );
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: personalnummer(),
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
    return { applicantId, requiredDocumentId: doc!.id };
  }

  function acquireClaim(applicantId: string, branch: Branch = "Mannheim") {
    return client.rpc("zvoove_export_acquire_claim", { p_applicant_id: applicantId, p_office_branch: branch, p_office_user_id: officeUserId });
  }

  function recordDocumentResult(params: {
    claimToken: string;
    applicantId: string;
    documentId: string;
    status: "success" | "failed" | "reconciliation_required";
    resourceId?: string;
    route?: string;
    checksum?: string;
    kontaktId?: number | null;
    contactId?: number | null;
    contactDbId?: number | null;
    errorCode?: string | null;
    errorHttpStatus?: number | null;
  }) {
    return client.rpc("zvoove_export_record_document_result", {
      p_claim_token: params.claimToken,
      p_applicant_id: params.applicantId,
      p_applicant_document_id: params.documentId,
      p_sha256_checksum: params.checksum ?? VALID_SHA256,
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: params.resourceId ?? "300000001",
      p_document_route: params.route ?? "PA",
      p_status: params.status,
      p_error_code: params.errorCode ?? null,
      p_error_http_status: params.errorHttpStatus ?? null,
      p_zvoove_kontakt_id: params.kontaktId ?? null,
      p_zvoove_contact_id: params.contactId ?? null,
      p_zvoove_contact_db_id: params.contactDbId ?? null,
    });
  }

  describe("applicant_required_documents_verified", () => {
    test("returns true only once every required document is current+verified", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const { data } = await client.rpc("applicant_required_documents_verified", { p_applicant_id: applicantId });
      expect(data).toBe(true);
    });

    test("returns false for an applicant with no documents at all", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      const { data } = await client.rpc("applicant_required_documents_verified", { p_applicant_id: applicantId });
      expect(data).toBe(false);
    });
  });

  describe("zvoove_export_record_document_result", () => {
    test("records a settled success row under an active claim", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success", contactId: 5, contactDbId: 0, kontaktId: 9 }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].status).toBe("success");

      const { data: row } = await client
        .from("applicant_zvoove_document_exports")
        .select("status, zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id, resolved_resource_type, document_route")
        .eq("applicant_document_id", requiredDocumentId)
        .single();
      expect(row).toMatchObject({
        status: "success",
        zvoove_kontakt_id: 9,
        zvoove_contact_id: 5,
        zvoove_contact_db_id: 0,
        resolved_resource_type: "candidate",
        document_route: "PA",
      });
    });

    test("a stale/foreign claim token is rejected with P0002, never inserting a row", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();

      expectRpcError(
        await recordDocumentResult({ claimToken: randomUUID(), applicantId, documentId: requiredDocumentId, status: "success" }),
        "P0002",
      );

      const { data: rows } = await client.from("applicant_zvoove_document_exports").select("id").eq("applicant_document_id", requiredDocumentId);
      expect(rows).toEqual([]);
    });

    test("a claim already finalized is rejected with P0002 — cannot record a document result after finalize", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "success" }));

      expectRpcError(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success" }), "P0002");
    });

    test("a document belonging to a different applicant is rejected with P0002", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const { requiredDocumentId: otherApplicantsDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(
        await recordDocumentResult({ claimToken, applicantId, documentId: otherApplicantsDocumentId, status: "success" }),
        "P0002",
      );
    });

    test("an invalid status is rejected with P0004", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(
        await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "pending" as never }),
        "P0004",
      );
    });

    test("a malformed checksum is rejected with P0004", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(
        await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success", checksum: "not-a-checksum" }),
        "P0004",
      );
    });

    test("a Kontakt id on an employee-resolved row is rejected by the table's own check constraint", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      const { error } = await client.rpc("zvoove_export_record_document_result", {
        p_claim_token: claimToken,
        p_applicant_id: applicantId,
        p_applicant_document_id: requiredDocumentId,
        p_sha256_checksum: VALID_SHA256,
        p_resolved_resource_type: "employee",
        p_resolved_resource_id: "400000009",
        p_document_route: "infection_protection_instruction",
        p_status: "success",
        p_zvoove_kontakt_id: 9,
        p_zvoove_contact_id: 5,
        p_zvoove_contact_db_id: 0,
      });
      expect(error).not.toBeNull();
    });
  });

  describe("zvoove_export_record_document_result — Ticket T11.2 error_http_status", () => {
    test("records a failed row with a valid error_code and error_http_status together", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(
        await recordDocumentResult({
          claimToken,
          applicantId,
          documentId: requiredDocumentId,
          status: "reconciliation_required",
          errorCode: "unexpected_status",
          errorHttpStatus: 400,
        }),
      );

      const { data: row } = await client
        .from("applicant_zvoove_document_exports")
        .select("status, error_code, error_http_status")
        .eq("applicant_document_id", requiredDocumentId)
        .single();
      expect(row).toMatchObject({ status: "reconciliation_required", error_code: "unexpected_status", error_http_status: 400 });
    });

    test("a failed/reconciliation_required row with no error_http_status supplied persists NULL, exactly like historical rows", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "failed" }));

      const { data: row } = await client
        .from("applicant_zvoove_document_exports")
        .select("error_code, error_http_status")
        .eq("applicant_document_id", requiredDocumentId)
        .single();
      expect(row).toMatchObject({ error_code: null, error_http_status: null });
    });

    test("a success row carrying error_code is rejected with P0004, never inserted", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(
        await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success", errorCode: "timeout" }),
        "P0004",
      );
      const { data: rows } = await client.from("applicant_zvoove_document_exports").select("id").eq("applicant_document_id", requiredDocumentId);
      expect(rows).toEqual([]);
    });

    test("a success row carrying error_http_status is rejected with P0004, never inserted", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(
        await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success", errorHttpStatus: 500 }),
        "P0004",
      );
      const { data: rows } = await client.from("applicant_zvoove_document_exports").select("id").eq("applicant_document_id", requiredDocumentId);
      expect(rows).toEqual([]);
    });

    test.each([50, 99, 600, 1000, -1])("an out-of-range error_http_status (%i) is rejected with P0004, never inserted", async (badStatus) => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(
        await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "failed", errorHttpStatus: badStatus }),
        "P0004",
      );
      const { data: rows } = await client.from("applicant_zvoove_document_exports").select("id").eq("applicant_document_id", requiredDocumentId);
      expect(rows).toEqual([]);
    });

    test.each([100, 400, 422, 599])("a boundary-valid error_http_status (%i) is accepted", async (goodStatus) => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(
        await recordDocumentResult({
          claimToken,
          applicantId,
          documentId: requiredDocumentId,
          status: "failed",
          errorCode: "unexpected_status",
          errorHttpStatus: goodStatus,
        }),
      );
      const { data: row } = await client
        .from("applicant_zvoove_document_exports")
        .select("error_http_status")
        .eq("applicant_document_id", requiredDocumentId)
        .single();
      expect(row!.error_http_status).toBe(goodStatus);
    });
  });

  describe("applicant_zvoove_document_exports — settled-identity idempotency constraint", () => {
    test("a second success row for the exact same (document, checksum, resource, route) violates the unique index — the DB-level idempotency backstop", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;
      expectRpcSuccess(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success" }));

      const { data: attempt } = await client
        .from("applicant_zvoove_export_attempts")
        .select("id")
        .eq("claim_token", claimToken)
        .single();

      // The RPC itself would reject a second call for this claim once
      // finalized (P0002) — this test isolates the TABLE's own
      // constraint specifically, via a direct insert using the same
      // identity key, bypassing the RPC's own claim-fencing entirely.
      await expect(
        dbPool.query(
          `insert into public.applicant_zvoove_document_exports
             (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status)
           values ($1, $2, $3, 'candidate', '300000001', 'PA', 'success')`,
          [attempt!.id, requiredDocumentId, VALID_SHA256],
        ),
      ).rejects.toThrow(/duplicate key|unique constraint/i);
    });

    test("a clean failed row does not block a fresh retry row for the same key", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "failed" }));
      // A second 'failed' row for the identical key is NOT blocked by
      // the settled-identity index (only success/reconciliation_required
      // are) — this directly exercises that the partial index's WHERE
      // clause is scoped correctly.
      expectRpcSuccess(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "failed" }));

      const { data: rows } = await client.from("applicant_zvoove_document_exports").select("status").eq("applicant_document_id", requiredDocumentId);
      expect(rows).toHaveLength(2);
      expect(rows!.every((r) => r.status === "failed")).toBe(true);
    });

    test("a settled reconciliation_required row blocks a further insert for the identical key at the database level", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "reconciliation_required" }));
      const { error } = await client.rpc("zvoove_export_record_document_result", {
        p_claim_token: claimToken,
        p_applicant_id: applicantId,
        p_applicant_document_id: requiredDocumentId,
        p_sha256_checksum: VALID_SHA256,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
        p_document_route: "PA",
        p_status: "reconciliation_required",
      });
      expect(error).not.toBeNull();
    });
  });

  describe("applicant_zvoove_document_exports — Ticket T11.4: PA and AE rows for the same source document coexist", () => {
    test("a settled reconciliation_required PA row and a settled success AE row for the exact same document/checksum can both exist, because document_route differentiates their settled identity", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed1 = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken1 = claimed1[0].export_claim_token as string;

      // Historical evidence: a PA-routed attempt settled at reconciliation_required
      // (mirrors Jasin's real T11.2 audit row) — recorded first, under its own claim.
      expectRpcSuccess(
        await recordDocumentResult({
          claimToken: claimToken1,
          applicantId,
          documentId: requiredDocumentId,
          status: "reconciliation_required",
          route: "PA",
          errorCode: "unexpected_status",
          errorHttpStatus: 400,
        }),
      );
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken1, p_status: "failed" }));

      // A later, unrelated attempt records the SAME document, SAME checksum,
      // but routed to AE (Ticket T11.4's temporary override) and settling
      // at success — must not collide with the historical PA row.
      const claimed2 = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken2 = claimed2[0].export_claim_token as string;
      expectRpcSuccess(
        await recordDocumentResult({
          claimToken: claimToken2,
          applicantId,
          documentId: requiredDocumentId,
          status: "success",
          route: "AE",
          kontaktId: 3,
          contactId: 601,
          contactDbId: 9000,
        }),
      );

      const { data: rows } = await client
        .from("applicant_zvoove_document_exports")
        .select("document_route, status, error_code, error_http_status, zvoove_kontakt_id")
        .eq("applicant_document_id", requiredDocumentId)
        .order("created_at");

      expect(rows).toHaveLength(2);
      expect(rows![0]).toMatchObject({ document_route: "PA", status: "reconciliation_required", error_code: "unexpected_status", error_http_status: 400 });
      expect(rows![1]).toMatchObject({ document_route: "AE", status: "success", zvoove_kontakt_id: 3 });
    });
  });

  describe("retention — Ticket T11 pre-commit review correction", () => {
    test("deleting an applicant with document-export evidence is blocked, not silently cascaded", async () => {
      const { applicantId, requiredDocumentId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;
      expectRpcSuccess(await recordDocumentResult({ claimToken, applicantId, documentId: requiredDocumentId, status: "success" }));

      await expect(dbPool.query("delete from public.applicants where id = $1", [applicantId])).rejects.toThrow(/violates foreign key constraint/i);

      // The applicant, its document, and the export evidence must all
      // still exist — the delete was rejected outright, not partially
      // applied.
      const { data: stillThere } = await client.from("applicants").select("id").eq("id", applicantId).maybeSingle();
      expect(stillThere).not.toBeNull();
      const { data: exportRow } = await client
        .from("applicant_zvoove_document_exports")
        .select("status")
        .eq("applicant_document_id", requiredDocumentId)
        .maybeSingle();
      expect(exportRow?.status).toBe("success");

      // Cleanup for this test only: explicitly clear the evidence row
      // before letting the outer afterEach delete the applicant.
      await dbPool.query("delete from public.applicant_zvoove_document_exports where applicant_document_id = $1", [requiredDocumentId]);
    });

    test("an applicant with only a structured export attempt and no document-export evidence still deletes cleanly (unaffected by this ticket)", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "success" }));

      // Deletes cleanly here; the outer afterEach's own tracker.cleanup()
      // delete is a harmless no-op against an already-deleted row.
      await expect(dbPool.query("delete from public.applicants where id = $1", [applicantId])).resolves.toBeDefined();
    });
  });

  describe("zvoove_export_finalize_attempt — Ticket T11 partial_success", () => {
    test("accepts partial_success as a valid terminal status", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "partial_success" }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].status).toBe("partial_success");
    });

    test("a full attempt's partial_success (structured phase ok, a document outstanding) still moves the workflow to exported, with its workflow event", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "partial_success" }));

      const { data: workflow } = await client.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
      expect(workflow!.status).toBe("exported");

      const { data: events } = await client.from("applicant_workflow_events").select("to_status").eq("applicant_id", applicantId);
      expect(events!.filter((e) => e.to_status === "exported")).toHaveLength(1);

      const { data: attempt } = await client.from("applicant_zvoove_export_attempts").select("status").eq("claim_token", claimToken).single();
      expect(attempt!.status).toBe("partial_success");
    });

    test.each(["failed", "verification_failed"])("a full attempt finalized as %s never moves the workflow", async (status) => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: status }));

      const { data: workflow } = await client.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
      expect(workflow!.status).toBe("export_ready");
    });

    test("still releases the claim on partial_success, exactly like every other terminal status", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "partial_success" }));

      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();
    });
  });

  describe("existing T9.1-T9.4 behavior remains unaffected", () => {
    test("success still transitions export_ready -> exported exactly as before", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "success" }));

      const { data: workflow } = await client.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
      expect(workflow!.status).toBe("exported");
    });

    test("an invalid finalize status is still rejected with P0004", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const claimToken = claimed[0].export_claim_token as string;

      expectRpcError(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: "not_a_real_status" }), "P0004");
    });
  });
});
