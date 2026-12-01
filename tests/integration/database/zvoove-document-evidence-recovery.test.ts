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

const CHECKSUM = "d".repeat(64);
const TARGET_ID = "300000042";
const NOTE = "Office bestätigt: Datei in zvoove nicht vorhanden. Begründung: Kollegin hat in zvoove nachgesehen.";
const RESOLVE_SIGNATURE =
  "public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer)";

type ExportRow = {
  id: string;
  status: string;
  error_code: string | null;
  error_http_status: number | null;
  failure_stage: string | null;
  file_size_bytes: number | null;
  zvoove_kontakt_id: number | null;
  zvoove_contact_id: number | null;
  zvoove_contact_db_id: number | null;
  reconciliation_resolved_at: Date | null;
  reconciliation_resolved_by: string | null;
  reconciliation_note: string | null;
  reconciliation_outcome: string | null;
  export_attempt_id: string;
};

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove_resolve_document_export_by_evidence + failure diagnostics", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let otherMannheimUserId: string;
  let berlinUserId: string;
  const emails = [generateSyntheticOfficeEmail(), generateSyntheticOfficeEmail(), generateSyntheticOfficeEmail()];

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: emails[0], password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherMannheimUserId = (await ensureTestOfficeUser(client, { email: emails[1], password: "Test-Password-1!", branch: "Mannheim" })).userId;
    berlinUserId = (await ensureTestOfficeUser(client, { email: emails[2], password: "Test-Password-1!", branch: "Berlin" })).userId;
  });

  afterEach(async () => {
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
    for (const email of emails) await deleteTestOfficeUser(client, email);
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
        p_personalnummer: `evidence-recovery-${Date.now()}-${randomUUID()}`,
        p_resource_type: "candidate",
        p_zvoove_resource_id: TARGET_ID,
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

  async function acquire(applicantId: string, scope: "full" | "documents_only", userId = officeUserId): Promise<string> {
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: userId,
        p_scope: scope,
      }),
    ) as Array<Record<string, unknown>>;
    return claimed[0].export_claim_token as string;
  }

  function record(
    claimToken: string,
    applicantId: string,
    documentId: string,
    over: Record<string, unknown> = {},
  ) {
    return client.rpc("zvoove_export_record_document_result", {
      p_claim_token: claimToken,
      p_applicant_id: applicantId,
      p_applicant_document_id: documentId,
      p_sha256_checksum: CHECKSUM,
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: TARGET_ID,
      p_document_route: "GB",
      p_status: "reconciliation_required",
      p_error_code: "server_error",
      p_error_http_status: 500,
      p_failure_stage: "file_upload",
      p_file_size_bytes: 10_002_671,
      ...over,
    });
  }

  async function finalize(claimToken: string, status: "partial_success" | "success" = "partial_success") {
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: claimToken,
        p_status: status,
        p_error_code: null,
        p_attempted_fields: [],
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: TARGET_ID,
      }),
    );
  }

  /** The production shape: a full export that left one document uncertain; the applicant is exported. */
  async function uncertainDocument(over: Record<string, unknown> = {}, aged = true) {
    const { applicantId, documentId } = await linkedApplicant();
    const fullClaim = await acquire(applicantId, "full");
    const recorded = expectRpcSuccess(await record(fullClaim, applicantId, documentId, over)) as { id: string }[];
    await finalize(fullClaim);
    if (aged) {
      await dbPool.query(`update public.applicant_zvoove_document_exports set created_at = now() - interval '11 minutes' where id = $1`, [recorded[0].id]);
    }
    return { applicantId, documentId, rowId: recorded[0].id };
  }

  function resolve(
    claimToken: string,
    ctx: { applicantId: string; documentId: string },
    over: Record<string, unknown> = {},
  ) {
    return client.rpc("zvoove_resolve_document_export_by_evidence", {
      p_claim_token: claimToken,
      p_applicant_id: ctx.applicantId,
      p_applicant_document_id: ctx.documentId,
      p_sha256_checksum: CHECKSUM,
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: TARGET_ID,
      p_document_route: "GB",
      p_resolved_by: officeUserId,
      p_outcome: "attested_absent",
      p_note: NOTE,
      ...over,
    });
  }

  async function row(rowId: string): Promise<ExportRow> {
    const { rows } = await dbPool.query<ExportRow>(
      `select id, status, error_code, error_http_status, failure_stage, file_size_bytes, zvoove_kontakt_id, zvoove_contact_id,
              zvoove_contact_db_id, reconciliation_resolved_at, reconciliation_resolved_by, reconciliation_note,
              reconciliation_outcome, export_attempt_id
       from public.applicant_zvoove_document_exports where id = $1`,
      [rowId],
    );
    return rows[0];
  }

  async function rowsFor(documentId: string): Promise<ExportRow[]> {
    const { rows } = await dbPool.query<ExportRow>(
      `select id, status, error_code, error_http_status, failure_stage, file_size_bytes, zvoove_kontakt_id, zvoove_contact_id,
              zvoove_contact_db_id, reconciliation_resolved_at, reconciliation_resolved_by, reconciliation_note,
              reconciliation_outcome, export_attempt_id
       from public.applicant_zvoove_document_exports where applicant_document_id = $1 order by created_at, id`,
      [documentId],
    );
    return rows;
  }

  async function uiState(applicantId: string, documentId: string): Promise<string | undefined> {
    const states = expectRpcSuccess(
      await client.rpc("office_get_document_export_states", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
    ) as { document_id: string; export_state: string }[];
    return states.find((s) => s.document_id === documentId)?.export_state;
  }

  describe("failure diagnostics are persisted", () => {
    test("stage, HTTP status and file size are stored with the uncertain row, and the row is read as reconciliation_required", async () => {
      const { applicantId, documentId, rowId } = await uncertainDocument();

      expect(await row(rowId)).toMatchObject({
        status: "reconciliation_required",
        error_code: "server_error",
        error_http_status: 500,
        failure_stage: "file_upload",
        file_size_bytes: 10_002_671,
        zvoove_contact_id: null,
      });
      expect(await uiState(applicantId, documentId)).toBe("reconciliation_required");
    });

    test("a file identity kept from an answered upload is persisted with the uncertain row", async () => {
      const { rowId } = await uncertainDocument({
        p_error_code: "invalid_response",
        p_error_http_status: null,
        p_failure_stage: "file_readback",
        p_zvoove_kontakt_id: 7,
        p_zvoove_contact_id: 7,
        p_zvoove_contact_db_id: 3,
      });

      expect(await row(rowId)).toMatchObject({ failure_stage: "file_readback", zvoove_kontakt_id: 7, zvoove_contact_id: 7, zvoove_contact_db_id: 3 });
    });

    test("failure_detail: a closed list issue is stored with a clean file_listing failure; omitting it keeps null", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const claim = await acquire(applicantId, "full");

      const withDetail = expectRpcSuccess(
        await record(claim, applicantId, documentId, {
          p_resolved_resource_type: "employee",
          p_document_route: "infection_protection_instruction",
          p_status: "failed",
          p_error_code: "invalid_response",
          p_error_http_status: null,
          p_failure_stage: "file_listing",
          p_failure_detail: "conflicting_duplicate",
        }),
      ) as { id: string }[];
      const withoutDetail = expectRpcSuccess(
        await record(claim, applicantId, documentId, {
          p_resolved_resource_type: "employee",
          p_document_route: "infection_protection_instruction",
          p_status: "failed",
          p_error_code: "server_error",
          p_error_http_status: 500,
          p_failure_stage: "file_listing",
        }),
      ) as { id: string }[];

      expect(await dbPool.query(`select failure_detail from public.applicant_zvoove_document_exports where id = $1`, [withDetail[0].id])).toMatchObject({
        rows: [{ failure_detail: "conflicting_duplicate" }],
      });
      expect(await dbPool.query(`select failure_detail from public.applicant_zvoove_document_exports where id = $1`, [withoutDetail[0].id])).toMatchObject({
        rows: [{ failure_detail: null }],
      });
    });

    test("failure_detail: outside the closed vocabulary is rejected (P0004) and a success row must not carry one", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const claim = await acquire(applicantId, "full");

      expectRpcError(await record(claim, applicantId, documentId, { p_status: "failed", p_failure_stage: "file_listing", p_failure_detail: "free text" }), "P0004");
      expectRpcError(
        await record(claim, applicantId, documentId, {
          p_status: "success",
          p_error_code: null,
          p_error_http_status: null,
          p_failure_stage: null,
          p_failure_detail: "duplicate_records",
        }),
        "P0004",
      );
    });

    test("the record function has exactly one overload and is executable by service_role only", async () => {
      const { rows } = await dbPool.query<{ args: string; svc: boolean; anon: boolean; auth: boolean }>(
        `select pg_get_function_identity_arguments(p.oid) as args,
                has_function_privilege('service_role', p.oid, 'execute') as svc,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as auth
         from pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.proname = 'zvoove_export_record_document_result'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].args).toContain("p_failure_detail text");
      expect(rows[0]).toMatchObject({ svc: true, anon: false, auth: false });
    });

    test("an invalid stage is rejected (P0004) and a success row must not carry a stage", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const claim = await acquire(applicantId, "full");

      expectRpcError(await record(claim, applicantId, documentId, { p_failure_stage: "somewhere" }), "P0004");
      expectRpcError(
        await record(claim, applicantId, documentId, {
          p_status: "success",
          p_error_code: null,
          p_error_http_status: null,
          p_failure_stage: "file_upload",
        }),
        "P0004",
      );
      expectRpcError(await record(claim, applicantId, documentId, { p_file_size_bytes: -1 }), "P0004");
    });
  });

  describe("attested_absent — an Office attestation releases the document for a normal retry", () => {
    test("an aged uncertain row becomes failed, with who/when/why/outcome recorded and the original error kept", async () => {
      const ctx = await uncertainDocument();
      const claim = await acquire(ctx.applicantId, "documents_only");

      const result = expectRpcSuccess(await resolve(claim, ctx)) as { resolution: string; document_export_id: string }[];

      expect(result[0]).toMatchObject({ resolution: "released", document_export_id: ctx.rowId });
      const after = await row(ctx.rowId);
      expect(after).toMatchObject({
        status: "failed",
        error_code: "server_error",
        error_http_status: 500,
        failure_stage: "file_upload",
        reconciliation_resolved_by: officeUserId,
        reconciliation_note: NOTE,
        reconciliation_outcome: "attested_absent",
      });
      expect(after.reconciliation_resolved_at).not.toBeNull();
      expect(await uiState(ctx.applicantId, ctx.documentId)).toBe("failed");
      expect(await rowsFor(ctx.documentId)).toHaveLength(1);
    });

    test("a too recent uncertain row is refused (P0006) and nothing changes — the write may still be landing", async () => {
      const ctx = await uncertainDocument({}, false);
      const claim = await acquire(ctx.applicantId, "documents_only");
      const before = await row(ctx.rowId);

      expectRpcError(await resolve(claim, ctx), "P0006");

      expect(await row(ctx.rowId)).toEqual(before);
      expect(await uiState(ctx.applicantId, ctx.documentId)).toBe("reconciliation_required");
    });

    test("a row that names a Zvoove file can never be released as absent (P0003)", async () => {
      const ctx = await uncertainDocument({ p_failure_stage: "file_readback", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 3 });
      const claim = await acquire(ctx.applicantId, "documents_only");

      expectRpcError(await resolve(claim, ctx), "P0003");

      expect((await row(ctx.rowId)).status).toBe("reconciliation_required");
    });
  });

  describe("adopted_existing — the file is already in Zvoove", () => {
    test("the uncertain row is kept as history (failed), a NEW success row names the file, and the document reads exported", async () => {
      const ctx = await uncertainDocument({}, false); // adopting needs no waiting: the file was actually found
      const claim = await acquire(ctx.applicantId, "documents_only");

      const result = expectRpcSuccess(
        await resolve(claim, ctx, { p_outcome: "adopted_existing", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 4 }),
      ) as { resolution: string; document_export_id: string }[];

      expect(result[0].resolution).toBe("adopted");
      const rows = await rowsFor(ctx.documentId);
      expect(rows).toHaveLength(2);
      const history = rows.find((r) => r.id === ctx.rowId)!;
      expect(history).toMatchObject({ status: "failed", reconciliation_outcome: "adopted_existing", reconciliation_resolved_by: officeUserId, error_http_status: 500 });
      const success = rows.find((r) => r.id === result[0].document_export_id)!;
      expect(success).toMatchObject({
        status: "success",
        zvoove_contact_id: 7,
        zvoove_contact_db_id: 4,
        error_code: null,
        error_http_status: null,
        failure_stage: null,
        file_size_bytes: 10_002_671,
      });
      expect(await uiState(ctx.applicantId, ctx.documentId)).toBe("exported");
    });

    test("adoption cannot create a duplicate: a second settled success for the same version/target/route is impossible", async () => {
      const ctx = await uncertainDocument({}, false);
      const claim = await acquire(ctx.applicantId, "documents_only");
      expectRpcSuccess(await resolve(claim, ctx, { p_outcome: "adopted_existing", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 4 }));

      // The same resolution again: the row is no longer awaiting reconciliation.
      expectRpcError(await resolve(claim, ctx, { p_outcome: "adopted_existing", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 4 }), "P0003");
      // And a direct second success for the same key hits the settled-identity unique index.
      const second = await record(claim, ctx.applicantId, ctx.documentId, {
        p_status: "success",
        p_error_code: null,
        p_error_http_status: null,
        p_failure_stage: null,
        p_zvoove_contact_id: 9,
        p_zvoove_contact_db_id: 9,
      });
      expect(second.error?.code).toBe("23505");
      expect((await rowsFor(ctx.documentId)).filter((r) => r.status === "success")).toHaveLength(1);
    });

    test("when the row already names a file, only that file can be adopted", async () => {
      const ctx = await uncertainDocument({ p_failure_stage: "file_readback", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 3 });
      const claim = await acquire(ctx.applicantId, "documents_only");

      expectRpcError(await resolve(claim, ctx, { p_outcome: "adopted_existing", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 99 }), "P0003");
      expect((await row(ctx.rowId)).status).toBe("reconciliation_required");

      expectRpcSuccess(await resolve(claim, ctx, { p_outcome: "adopted_existing", p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 3 }));
      expect(await uiState(ctx.applicantId, ctx.documentId)).toBe("exported");
    });
  });

  describe("authorization, branch and claim fencing", () => {
    test("an Office user of ANOTHER branch can neither claim nor resolve", async () => {
      const ctx = await uncertainDocument();
      // Another branch's account can no longer take a claim here at all ...
      expectRpcError(
        await client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: ctx.applicantId,
          p_office_branch: "Mannheim",
          p_office_user_id: berlinUserId,
          p_scope: "documents_only",
        }),
        "P0002",
      );
      // ... and cannot resolve under a claim somebody else holds.
      const claim = await acquire(ctx.applicantId, "documents_only");
      const before = await row(ctx.rowId);

      expectRpcError(await resolve(claim, ctx, { p_resolved_by: berlinUserId }), "P0002");

      // The resolution checks the branch itself too: even if the pending attempt named the other account (which
      // only the database owner can arrange now), resolving is refused.
      await dbPool.query("update public.applicant_zvoove_export_attempts set initiated_by = $2 where claim_token = $1", [
        claim,
        berlinUserId,
      ]);
      expectRpcError(await resolve(claim, ctx, { p_resolved_by: berlinUserId }), "P0002");

      expect(await row(ctx.rowId)).toEqual(before);
    });

    test("the claim must have been taken by the resolving user", async () => {
      const ctx = await uncertainDocument();
      const claim = await acquire(ctx.applicantId, "documents_only", officeUserId);

      expectRpcError(await resolve(claim, ctx, { p_resolved_by: otherMannheimUserId }), "P0002");

      expect((await row(ctx.rowId)).status).toBe("reconciliation_required");
    });

    test("a made-up, stale or finalized claim token changes nothing", async () => {
      const ctx = await uncertainDocument();
      expectRpcError(await resolve(randomUUID(), ctx), "P0002");

      const claim = await acquire(ctx.applicantId, "documents_only");
      await finalize(claim, "success");
      expectRpcError(await resolve(claim, ctx), "P0002");

      expect((await row(ctx.rowId)).status).toBe("reconciliation_required");
    });

    test("only a documents_only claim may resolve — a full-export claim cannot", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const fullClaim = await acquire(applicantId, "full");
      const recorded = expectRpcSuccess(await record(fullClaim, applicantId, documentId)) as { id: string }[];
      await dbPool.query(`update public.applicant_zvoove_document_exports set created_at = now() - interval '11 minutes' where id = $1`, [recorded[0].id]);

      expectRpcError(await resolve(fullClaim, { applicantId, documentId }), "P0002");

      expect((await row(recorded[0].id)).status).toBe("reconciliation_required");
    });

    test("a resolution for another target than the applicant's current Zvoove link is refused", async () => {
      const ctx = await uncertainDocument();
      const claim = await acquire(ctx.applicantId, "documents_only");

      expectRpcError(await resolve(claim, ctx, { p_resolved_resource_id: "999999999" }), "P0003");
    });

    test("a document of ANOTHER applicant cannot be resolved through this applicant's claim", async () => {
      const mine = await uncertainDocument();
      const other = await uncertainDocument();
      const claim = await acquire(mine.applicantId, "documents_only");

      expectRpcError(await resolve(claim, { applicantId: mine.applicantId, documentId: other.documentId }), "P0003");

      expect((await row(other.rowId)).status).toBe("reconciliation_required");
    });

    test("the OLD unguarded reconciliation function is disabled: it raises, changes nothing, and service_role can no longer execute it", async () => {
      const ctx = await uncertainDocument();
      const before = await row(ctx.rowId);

      const refused = await client.rpc("zvoove_resolve_document_export_reconciliation", {
        p_document_export_id: ctx.rowId,
        p_resolved_by: officeUserId,
        p_note: "irgendeine Notiz",
      });
      expect(refused.error).not.toBeNull(); // permission denied for service_role (and would raise P0003 even for the owner)

      const { rows } = await dbPool.query<{ service_role: boolean; anon: boolean; authenticated: boolean }>(
        `select has_function_privilege('service_role', $1, 'execute') as service_role,
                has_function_privilege('anon', $1, 'execute') as anon,
                has_function_privilege('authenticated', $1, 'execute') as authenticated`,
        ["public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text)"],
      );
      expect(rows[0]).toEqual({ service_role: false, anon: false, authenticated: false });
      await expect(
        dbPool.query("select * from public.zvoove_resolve_document_export_reconciliation($1, $2, 'x')", [ctx.rowId, officeUserId]),
      ).rejects.toMatchObject({ code: "P0003" });
      expect(await row(ctx.rowId)).toEqual(before);
    });

    test("anon and authenticated cannot execute the function", async () => {
      const { rows } = await dbPool.query<{ anon: boolean; authenticated: boolean; service_role: boolean }>(
        `select has_function_privilege('anon', $1, 'execute') as anon,
                has_function_privilege('authenticated', $1, 'execute') as authenticated,
                has_function_privilege('service_role', $1, 'execute') as service_role`,
        [RESOLVE_SIGNATURE],
      );
      expect(rows[0]).toEqual({ anon: false, authenticated: false, service_role: true });
    });
  });

  describe("input validation and untouched evidence", () => {
    test("a blank note, an unknown outcome, and mismatched identifiers are rejected (P0004) before anything changes", async () => {
      const ctx = await uncertainDocument();
      const claim = await acquire(ctx.applicantId, "documents_only");

      expectRpcError(await resolve(claim, ctx, { p_note: "   " }), "P0004");
      expectRpcError(await resolve(claim, ctx, { p_note: "x".repeat(1001) }), "P0004");
      expectRpcError(await resolve(claim, ctx, { p_outcome: "released" }), "P0004");
      expectRpcError(await resolve(claim, ctx, { p_outcome: "confirmed_absent" }), "P0004"); // the system never concludes absence itself
      expectRpcError(await resolve(claim, ctx, { p_outcome: "adopted_existing" }), "P0004"); // needs identifiers
      expectRpcError(await resolve(claim, ctx, { p_zvoove_contact_id: 7, p_zvoove_contact_db_id: 3 }), "P0004"); // absent must carry none
      expectRpcError(await resolve(claim, ctx, { p_sha256_checksum: "NOT-A-CHECKSUM" }), "P0004");

      expect((await row(ctx.rowId)).status).toBe("reconciliation_required");
    });

    test("an exported (success) document is not awaiting reconciliation (P0003) and its row stays byte-identical", async () => {
      const { applicantId, documentId } = await linkedApplicant();
      const fullClaim = await acquire(applicantId, "full");
      const recorded = expectRpcSuccess(
        await record(fullClaim, applicantId, documentId, {
          p_status: "success",
          p_error_code: null,
          p_error_http_status: null,
          p_failure_stage: null,
          p_zvoove_kontakt_id: 2,
          p_zvoove_contact_id: 5,
          p_zvoove_contact_db_id: 0,
        }),
      ) as { id: string }[];
      await finalize(fullClaim);
      const before = await row(recorded[0].id);
      const claim = await acquire(applicantId, "documents_only");

      expectRpcError(await resolve(claim, { applicantId, documentId }, { p_outcome: "adopted_existing", p_zvoove_contact_id: 1, p_zvoove_contact_db_id: 1 }), "P0003");
      expectRpcError(await resolve(claim, { applicantId, documentId }), "P0003");

      expect(await row(recorded[0].id)).toEqual(before);
      expect(await uiState(applicantId, documentId)).toBe("exported");
    });

    test("a failed attempt to recover leaves the uncertain state exactly as it was", async () => {
      const ctx = await uncertainDocument({}, false);
      const claim = await acquire(ctx.applicantId, "documents_only");
      const before = await rowsFor(ctx.documentId);

      expectRpcError(await resolve(claim, ctx), "P0006");
      expectRpcError(await resolve(claim, ctx, { p_resolved_by: berlinUserId }), "P0002");

      expect(await rowsFor(ctx.documentId)).toEqual(before);
      expect(await uiState(ctx.applicantId, ctx.documentId)).toBe("reconciliation_required");
    });
  });
});
