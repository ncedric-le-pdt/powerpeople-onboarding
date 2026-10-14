import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  completeNonEuApplicantProfile,
  officeVerifyDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const TARGET_ID = "300000077";
const KEY = "a".repeat(64);
const FRONT_SHA = "b".repeat(64);
const BACK_SHA = "c".repeat(64);
const CONTENT_SHA = "d".repeat(64);

type StateRow = { document_id: string; export_state: string };

describe.skipIf(!hasIsolatedTestEnvironment)("combined front + back export evidence", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const email = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email, password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });

  afterEach(async () => {
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      const ids = `select id from public.applicant_documents where applicant_id = any($1::uuid[])`;
      await dbPool.query(`delete from public.applicant_zvoove_document_export_sources where anchor_document_id in (${ids})`, [applicantIds]);
      await dbPool.query(`delete from public.applicant_zvoove_document_exports where applicant_document_id in (${ids})`, [applicantIds]);
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, email);
  });

  type Ctx = { applicantId: string; frontId: string; backId: string; workFrontId: string; workBackId: string; otherId: string };

  /** Non-EU applicant: Aufenthaltstitel + Arbeitserlaubnis each with Vorseite and Rückseite, everything verified, linked to a candidate. */
  async function exportReadyApplicant(): Promise<Ctx> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeNonEuApplicantProfile(client, applicantId, undefined, { employmentV2: true });

    const { data: requirements } = await client
      .from("applicant_document_requirements")
      .select("id, document_type, is_required")
      .eq("applicant_id", applicantId);

    const ids: Record<string, string> = {};
    for (const requirement of requirements ?? []) {
      const sided = requirement.document_type === "residence_permit" || requirement.document_type === "work_permit";
      if (!requirement.is_required && !sided) continue;
      for (const side of sided ? (["front", "back"] as const) : [null]) {
        const fixture = tinyPngFixture();
        const prep = expectRpcSuccess(
          await client.rpc("prepare_document_upload", {
            p_applicant_id: applicantId,
            p_requirement_id: requirement.id,
            p_original_filename: fixture.filename,
            p_mime_type: fixture.mimeType,
            p_file_size: fixture.fileSize,
            p_replaced_document_id: null,
            p_side: side,
          }),
        )[0] as { document_id: string; storage_path: string };
        await uploadTinyFixture(client, prep.storage_path);
        tracker.trackStoragePath(prep.storage_path);
        expectRpcSuccess(await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id }));
        ids[`${requirement.document_type}:${side ?? "none"}`] = prep.document_id;
      }
    }

    await officeVerifyDocumentsForTest(client, applicantId, Object.values(ids), officeUserId);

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
        p_personalnummer: `combined-${Date.now()}-${randomUUID()}`,
        p_resource_type: "candidate",
        p_zvoove_resource_id: TARGET_ID,
        p_zvoove_office_id: 100,
      }),
    );

    return {
      applicantId,
      frontId: ids["residence_permit:front"],
      backId: ids["residence_permit:back"],
      workFrontId: ids["work_permit:front"],
      workBackId: ids["work_permit:back"],
      otherId: Object.entries(ids).find(([key]) => key.endsWith(":none"))![1],
    };
  }

  async function acquire(applicantId: string, scope: "full" | "documents_only" = "full"): Promise<string> {
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
        p_scope: scope,
      }),
    ) as Array<Record<string, unknown>>;
    return claimed[0].export_claim_token as string;
  }

  const sources = (frontId: string, backId: string) => [
    { document_id: frontId, side: "front", sha256: FRONT_SHA, combined_content_sha256: CONTENT_SHA },
    { document_id: backId, side: "back", sha256: BACK_SHA, combined_content_sha256: CONTENT_SHA },
  ];

  function record(claimToken: string, applicantId: string, anchorId: string, over: Record<string, unknown> = {}) {
    return client.rpc("zvoove_export_record_document_result", {
      p_claim_token: claimToken,
      p_applicant_id: applicantId,
      p_applicant_document_id: anchorId,
      p_sha256_checksum: KEY,
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: TARGET_ID,
      p_document_route: "AE",
      p_status: "success",
      p_zvoove_kontakt_id: 5,
      p_zvoove_contact_id: 5,
      p_zvoove_contact_db_id: 2,
      p_file_size_bytes: 1234,
      ...over,
    });
  }

  async function states(applicantId: string): Promise<Record<string, string>> {
    const rows = expectRpcSuccess(
      await client.rpc("office_get_document_export_states", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
    ) as StateRow[];
    return Object.fromEntries(rows.map((row) => [row.document_id, row.export_state]));
  }

  async function sourceRows(anchorId: string) {
    const { rows } = await dbPool.query<{ source_document_id: string; side: string; source_sha256: string; combined_content_sha256: string | null }>(
      "select source_document_id, side, source_sha256, combined_content_sha256 from public.applicant_zvoove_document_export_sources where anchor_document_id = $1 order by side",
      [anchorId],
    );
    return rows;
  }

  test("a combined export is ONE row anchored on the front; both source documents, their hashes and the PDF hash are recorded with it", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);

    const recorded = expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) })) as { id: string }[];

    const { rows: exports } = await dbPool.query(
      "select id, applicant_document_id, status from public.applicant_zvoove_document_exports where applicant_document_id = any($1::uuid[])",
      [[ctx.frontId, ctx.backId]],
    );
    expect(exports).toEqual([{ id: recorded[0].id, applicant_document_id: ctx.frontId, status: "success" }]);
    expect(await sourceRows(ctx.frontId)).toEqual([
      { source_document_id: ctx.backId, side: "back", source_sha256: BACK_SHA, combined_content_sha256: CONTENT_SHA },
      { source_document_id: ctx.frontId, side: "front", source_sha256: FRONT_SHA, combined_content_sha256: CONTENT_SHA },
    ]);
  });

  test("both sides read as exported; unrelated documents are untouched", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);
    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) }));

    const result = await states(ctx.applicantId);

    expect(result[ctx.frontId]).toBe("exported");
    expect(result[ctx.backId]).toBe("exported");
    expect(result[ctx.workFrontId]).toBe("not_exported");
    expect(result[ctx.workBackId]).toBe("not_exported");
    expect(result[ctx.otherId]).toBe("not_exported");
  });

  test("an uncertain combined upload reads as reconciliation_required on BOTH sides; a clean failure as failed on both", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);

    expectRpcSuccess(
      await record(claim, ctx.applicantId, ctx.frontId, {
        p_status: "failed",
        p_error_code: "timeout",
        p_failure_stage: "contact_lookup",
        p_zvoove_kontakt_id: null,
        p_zvoove_contact_id: null,
        p_zvoove_contact_db_id: null,
        p_source_documents: sources(ctx.frontId, ctx.backId),
      }),
    );
    expect(await states(ctx.applicantId)).toMatchObject({ [ctx.frontId]: "failed", [ctx.backId]: "failed" });

    expectRpcSuccess(
      await record(claim, ctx.applicantId, ctx.frontId, {
        p_status: "reconciliation_required",
        p_error_code: "server_error",
        p_error_http_status: 500,
        p_failure_stage: "file_upload",
        p_zvoove_kontakt_id: null,
        p_zvoove_contact_id: null,
        p_zvoove_contact_db_id: null,
        p_source_documents: sources(ctx.frontId, ctx.backId),
      }),
    );
    expect(await states(ctx.applicantId)).toMatchObject({ [ctx.frontId]: "reconciliation_required", [ctx.backId]: "reconciliation_required" });
    // the retry of a failed row kept the same two source rows, not four
    expect(await sourceRows(ctx.frontId)).toHaveLength(2);
  });

  test("an uncertain combined upload that is adopted from Zvoove reads as exported on both sides (the source link follows the key, not the row)", async () => {
    const ctx = await exportReadyApplicant();
    const fullClaim = await acquire(ctx.applicantId);
    const uncertain = expectRpcSuccess(
      await record(fullClaim, ctx.applicantId, ctx.frontId, {
        p_status: "reconciliation_required",
        p_error_code: "server_error",
        p_error_http_status: 500,
        p_failure_stage: "file_upload",
        p_zvoove_kontakt_id: null,
        p_zvoove_contact_id: null,
        p_zvoove_contact_db_id: null,
        p_source_documents: sources(ctx.frontId, ctx.backId),
      }),
    ) as { id: string }[];
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: fullClaim,
        p_status: "partial_success",
        p_error_code: null,
        p_attempted_fields: [],
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: TARGET_ID,
      }),
    );
    await dbPool.query("update public.applicant_zvoove_document_exports set created_at = now() - interval '11 minutes' where id = $1", [uncertain[0].id]);

    const recoveryClaim = await acquire(ctx.applicantId, "documents_only");
    const resolved = expectRpcSuccess(
      await client.rpc("zvoove_resolve_document_export_by_evidence", {
        p_claim_token: recoveryClaim,
        p_applicant_id: ctx.applicantId,
        p_applicant_document_id: ctx.frontId,
        p_sha256_checksum: KEY,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: TARGET_ID,
        p_document_route: "AE",
        p_resolved_by: officeUserId,
        p_outcome: "adopted_existing",
        p_note: "identische Datei in zvoove gefunden",
        p_zvoove_contact_id: 9,
        p_zvoove_contact_db_id: 4,
      }),
    ) as { resolution: string }[];

    expect(resolved[0].resolution).toBe("adopted");
    expect(await states(ctx.applicantId)).toMatchObject({ [ctx.frontId]: "exported", [ctx.backId]: "exported" });
  });

  test("replacing either side makes the earlier combined export stale: both sides read as not exported again", async () => {
    for (const replaced of ["front", "back"] as const) {
      const ctx = await exportReadyApplicant();
      const claim = await acquire(ctx.applicantId);
      expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) }));
      expect(await states(ctx.applicantId)).toMatchObject({ [ctx.frontId]: "exported", [ctx.backId]: "exported" });

      await dbPool.query("update public.applicant_documents set status = 'superseded' where id = $1", [replaced === "front" ? ctx.frontId : ctx.backId]);

      const after = await states(ctx.applicantId);
      const survivor = replaced === "front" ? ctx.backId : ctx.frontId;
      expect(after[survivor]).toBe("not_exported");
      expect(after[replaced === "front" ? ctx.frontId : ctx.backId]).toBeUndefined();
      // the old evidence is kept as history
      expect(await sourceRows(ctx.frontId)).toHaveLength(2);
    }
  });

  test("exactly one settled combined row per pair and content version: a second success for the same key is refused (23505)", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);
    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) }));

    const second = await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) });

    expect(second.error?.code).toBe("23505");
    expect(await sourceRows(ctx.frontId)).toHaveLength(2);
  });

  test("two concurrent attempts to record the same combined export: exactly one wins, no duplicate evidence", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);

    const results = await Promise.all(
      Array.from({ length: 4 }, () => record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) })),
    );

    expect(results.filter((result) => result.error === null)).toHaveLength(1);
    expect(results.filter((result) => result.error?.code === "23505")).toHaveLength(3);
    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_zvoove_document_exports where applicant_document_id = $1 and status = 'success'", [ctx.frontId]);
    expect(rows[0].n).toBe(1);
    expect(await sourceRows(ctx.frontId)).toHaveLength(2);
  });

  test("a changed side is a different key and may be exported once more", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);
    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) }));

    const newKey = "e".repeat(64);
    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_sha256_checksum: newKey, p_source_documents: sources(ctx.frontId, ctx.backId) }));

    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_zvoove_document_export_sources where anchor_document_id = $1", [ctx.frontId]);
    expect(rows[0].n).toBe(4);
  });

  describe("the source list is validated before anything is written", () => {
    async function expectRejected(over: (ctx: Ctx) => Record<string, unknown>, code: string) {
      const ctx = await exportReadyApplicant();
      const claim = await acquire(ctx.applicantId);

      expectRpcError(await record(claim, ctx.applicantId, ctx.frontId, over(ctx)), code);

      const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_zvoove_document_exports where applicant_document_id = $1", [ctx.frontId]);
      expect(rows[0].n).toBe(0);
      expect(await sourceRows(ctx.frontId)).toHaveLength(0);
    }

    test("not exactly two sources", () => expectRejected((ctx) => ({ p_source_documents: sources(ctx.frontId, ctx.backId).slice(0, 1) }), "P0004"));
    test("two fronts", () =>
      expectRejected(
        (ctx) => ({ p_source_documents: [sources(ctx.frontId, ctx.backId)[0], { ...sources(ctx.frontId, ctx.backId)[0], document_id: ctx.backId }] }),
        "P0004",
      ));
    test("a front that is not the anchor document", () => expectRejected((ctx) => ({ p_source_documents: sources(ctx.backId, ctx.frontId) }), "P0004"));
    test("an unknown side", () =>
      expectRejected((ctx) => ({ p_source_documents: [sources(ctx.frontId, ctx.backId)[0], { ...sources(ctx.frontId, ctx.backId)[1], side: "left" }] }), "P0004"));
    test("a malformed source hash", () =>
      expectRejected((ctx) => ({ p_source_documents: [sources(ctx.frontId, ctx.backId)[0], { ...sources(ctx.frontId, ctx.backId)[1], sha256: "xyz" }] }), "P0004"));
    test("a back from a different requirement (work permit instead of residence permit)", () =>
      expectRejected((ctx) => ({ p_source_documents: sources(ctx.frontId, ctx.workBackId) }), "P0004"));
    test("a document of another applicant as the back", async () => {
      const ctx = await exportReadyApplicant();
      const foreign = await exportReadyApplicant();
      const claim = await acquire(ctx.applicantId);

      expectRpcError(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, foreign.backId) }), "P0002");
      expect(await sourceRows(ctx.frontId)).toHaveLength(0);
    });
    test("a document type without sides cannot be exported as a pair", async () => {
      const ctx = await exportReadyApplicant();
      const claim = await acquire(ctx.applicantId);

      expectRpcError(
        await record(claim, ctx.applicantId, ctx.otherId, { p_document_route: "GB", p_source_documents: sources(ctx.otherId, ctx.otherId) }),
        "P0004",
      );
    });
  });

  test("a combined export needs the applicant's own live claim, like every other record (stale token refused)", async () => {
    const ctx = await exportReadyApplicant();

    expectRpcError(await record(randomUUID(), ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) }), "P0002");
  });

  test("a single-document export is recorded exactly as before: no source rows, state as before", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);

    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.otherId, { p_document_route: "GB" }));

    expect(await sourceRows(ctx.otherId)).toHaveLength(0);
    expect(await states(ctx.applicantId)).toMatchObject({ [ctx.otherId]: "exported", [ctx.frontId]: "not_exported", [ctx.backId]: "not_exported" });
  });

  test("the evidence of a legacy single-side export (before combined PDFs) still reads as that side exported", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);

    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_sha256_checksum: FRONT_SHA }));

    expect(await states(ctx.applicantId)).toMatchObject({ [ctx.frontId]: "exported", [ctx.backId]: "not_exported" });
  });

  test("the sources table is readable by the service role but not writable through the API", async () => {
    const ctx = await exportReadyApplicant();
    const claim = await acquire(ctx.applicantId);
    expectRpcSuccess(await record(claim, ctx.applicantId, ctx.frontId, { p_source_documents: sources(ctx.frontId, ctx.backId) }));

    const read = await client.from("applicant_zvoove_document_export_sources").select("source_document_id, side").eq("anchor_document_id", ctx.frontId);
    expect(read.error).toBeNull();
    expect(read.data).toHaveLength(2);

    const write = await client.from("applicant_zvoove_document_export_sources").delete().eq("anchor_document_id", ctx.frontId);
    expect(write.error?.code).toBe("42501");
  });
});
