import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  officeVerifyDocumentsForTest,
  uploadRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const CHECKSUM = "b".repeat(64);
const OTHER_BRANCH: Branch = "Hannover";

function personalnummer(): string {
  return `zvoove-incremental-test-${Date.now()}-${randomUUID()}`;
}

type DocMode = "none" | "uploaded" | "verified";

describe.skipIf(!hasIsolatedTestEnvironment)("Zvoove incremental export — scope, finalize and document export state", () => {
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
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      // Document-export evidence is RESTRICT-protected by design; test cleanup clears it first.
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

  /** A submitted, Zvoove-linked applicant at export_ready, with documents in the requested state. */
  async function linkedApplicant(mode: DocMode): Promise<{ applicantId: string; documents: { documentId: string; documentType: string }[] }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    const documents = mode === "none" ? [] : await uploadRequiredDocumentsForTest(client, applicantId, tracker);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );
    if (mode === "verified") {
      await officeVerifyDocumentsForTest(client, applicantId, documents.map((d) => d.documentId), officeUserId);
    }
    expectRpcSuccess(await transition(applicantId, "export_ready"));
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: personalnummer(),
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    return { applicantId, documents };
  }

  function transition(applicantId: string, target: string) {
    return client.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: target,
      p_office_user_id: officeUserId,
      p_office_branch: "Mannheim",
    });
  }

  function acquire(applicantId: string, scope?: string, branch: Branch = "Mannheim") {
    return client.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: branch,
      p_office_user_id: officeUserId,
      ...(scope === undefined ? {} : { p_scope: scope }),
    });
  }

  async function claimToken(applicantId: string, scope?: string): Promise<string> {
    const rows = expectRpcSuccess(await acquire(applicantId, scope)) as Array<Record<string, unknown>>;
    return rows[0].export_claim_token as string;
  }

  function finalize(token: string, status: string) {
    return client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: status });
  }

  async function workflowStatus(applicantId: string): Promise<string> {
    const { data } = await client.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
    return data!.status;
  }

  function record(params: {
    token: string;
    applicantId: string;
    documentId: string;
    status: "success" | "failed" | "reconciliation_required";
    resourceId?: string;
    route?: string;
    checksum?: string;
  }) {
    return client.rpc("zvoove_export_record_document_result", {
      p_claim_token: params.token,
      p_applicant_id: params.applicantId,
      p_applicant_document_id: params.documentId,
      p_sha256_checksum: params.checksum ?? CHECKSUM,
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: params.resourceId ?? "300000001",
      p_document_route: params.route ?? "GB",
      p_status: params.status,
      p_error_code: params.status === "success" ? null : "timeout",
      p_error_http_status: null,
      p_zvoove_kontakt_id: params.status === "success" ? 9 : null,
      p_zvoove_contact_id: params.status === "success" ? 5 : null,
      p_zvoove_contact_db_id: params.status === "success" ? 0 : null,
    });
  }

  async function exportStates(applicantId: string, branch: Branch = "Mannheim") {
    const rows = expectRpcSuccess(
      await client.rpc("office_get_document_export_states", { p_applicant_id: applicantId, p_office_branch: branch }),
    ) as Array<{ document_id: string; export_state: string; target_resource_type: string }>;
    return new Map(rows.map((r) => [r.document_id, r.export_state]));
  }

  /** Runs a full export attempt to exported so the applicant reaches the documents_only stage. */
  async function exportedApplicant(mode: DocMode) {
    const applicant = await linkedApplicant(mode);
    expectRpcSuccess(await finalize(await claimToken(applicant.applicantId), "success"));
    expect(await workflowStatus(applicant.applicantId)).toBe("exported");
    return applicant;
  }

  describe("full scope — document completeness no longer matters", () => {
    test.each<DocMode>(["none", "uploaded", "verified"])("a full claim is granted with documents %s", async (mode) => {
      const { applicantId } = await linkedApplicant(mode);
      const rows = expectRpcSuccess(await acquire(applicantId)) as unknown[];
      expect(rows).toHaveLength(1);
    });

    test("a full claim is granted with a rejected document", async () => {
      const { applicantId, documents } = await linkedApplicant("uploaded");
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documents[0].documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "unleserlich",
          p_office_branch: "Mannheim",
        }),
      );
      expect(expectRpcSuccess(await acquire(applicantId)) as unknown[]).toHaveLength(1);
    });

    test("an omitted scope means full and is recorded on the attempt", async () => {
      const { applicantId } = await linkedApplicant("none");
      const token = await claimToken(applicantId);
      const { data } = await client.from("applicant_zvoove_export_attempts").select("scope").eq("claim_token", token).single();
      expect(data!.scope).toBe("full");
    });

    test("a full claim on an already exported applicant is denied (P0003) — no profile re-export", async () => {
      const { applicantId } = await exportedApplicant("none");
      expectRpcError(await acquire(applicantId, "full"), "P0003");
    });

    test("full structured success moves to exported even with no verified document; a partial_success attempt does too", async () => {
      const a = await linkedApplicant("none");
      expectRpcSuccess(await finalize(await claimToken(a.applicantId), "partial_success"));
      expect(await workflowStatus(a.applicantId)).toBe("exported");
      const { data } = await client.from("applicant_zvoove_export_attempts").select("status, scope").eq("applicant_id", a.applicantId).single();
      expect(data).toMatchObject({ status: "partial_success", scope: "full" });
    });
  });

  describe("documents_only scope", () => {
    test("requires workflow exported: export_ready and a not-yet-submitted applicant are denied with P0003", async () => {
      const { applicantId } = await linkedApplicant("verified");
      expectRpcError(await acquire(applicantId, "documents_only"), "P0003");

      const { applicantId: newApplicant } = await createSyntheticApplicant(client);
      tracker.track(newApplicant);
      await completeEuApplicantProfile(client, newApplicant);
      expectRpcError(await acquire(newApplicant, "documents_only"), "P0003");
    });

    test("is granted for an exported applicant and records scope documents_only", async () => {
      const { applicantId } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      const { data } = await client
        .from("applicant_zvoove_export_attempts")
        .select("scope, status")
        .eq("claim_token", token)
        .single();
      expect(data).toEqual({ scope: "documents_only", status: "pending" });
    });

    test("an invalid scope is rejected with P0004 and takes no claim", async () => {
      const { applicantId } = await linkedApplicant("none");
      expectRpcError(await acquire(applicantId, "everything"), "P0004");
      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();
    });

    test("shares the applicant claim with the full export: neither can run while the other holds it", async () => {
      const { applicantId } = await linkedApplicant("none");
      const fullToken = await claimToken(applicantId, "full");
      // A second full claim and a documents_only claim both see the live claim.
      expect(expectRpcSuccess(await acquire(applicantId, "full")) as unknown[]).toHaveLength(0);
      expectRpcSuccess(await finalize(fullToken, "success"));

      const docsToken = await claimToken(applicantId, "documents_only");
      expect(expectRpcSuccess(await acquire(applicantId, "documents_only")) as unknown[]).toHaveLength(0);
      expectRpcSuccess(await finalize(docsToken, "success"));
    });

    test.each(["success", "partial_success", "failed"])("finalize %s never touches the workflow and writes no workflow event", async (status) => {
      const { applicantId } = await exportedApplicant("verified");
      const { data: before } = await client.from("applicant_workflow_events").select("id").eq("applicant_id", applicantId);
      const token = await claimToken(applicantId, "documents_only");

      expectRpcSuccess(await finalize(token, status));

      expect(await workflowStatus(applicantId)).toBe("exported");
      const { data: after } = await client.from("applicant_workflow_events").select("id").eq("applicant_id", applicantId);
      expect(after).toHaveLength(before!.length);
      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();
    });

    test("finalize cannot move the workflow even if it were export_ready — the attempt's own scope decides, not the workflow", async () => {
      const { applicantId } = await exportedApplicant("none");
      const token = await claimToken(applicantId, "documents_only");
      await dbPool.query("update public.applicant_office_workflow set status = 'export_ready' where applicant_id = $1", [applicantId]);

      expectRpcSuccess(await finalize(token, "success"));

      expect(await workflowStatus(applicantId)).toBe("export_ready");
    });
  });

  describe("branch isolation", () => {
    test("both scopes refuse another branch's Office user with P0002", async () => {
      const full = await linkedApplicant("verified");
      expectRpcError(await acquire(full.applicantId, "full", OTHER_BRANCH), "P0002");

      const exported = await exportedApplicant("verified");
      expectRpcError(await acquire(exported.applicantId, "documents_only", OTHER_BRANCH), "P0002");

      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", exported.applicantId).single();
      expect(link!.export_claim_token).toBeNull();
    });

    test("office_get_document_export_states refuses another branch with P0002 and requires a branch", async () => {
      const { applicantId } = await linkedApplicant("verified");
      expectRpcError(
        await client.rpc("office_get_document_export_states", { p_applicant_id: applicantId, p_office_branch: OTHER_BRANCH }),
        "P0002",
      );
      expectRpcError(await client.rpc("office_get_document_export_states", { p_applicant_id: applicantId }), "P0004");
    });
  });

  describe("office_get_document_export_states — derived only from per-document export evidence", () => {
    test("no evidence reads not_exported, even for an exported applicant", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const states = await exportStates(applicantId);
      for (const doc of documents) {
        expect(states.get(doc.documentId)).toBe("not_exported");
      }
    });

    test("success -> exported; failed -> failed; reconciliation_required -> reconciliation_required", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      expect(documents.length).toBeGreaterThanOrEqual(1);
      const [d0] = documents;
      const token = await claimToken(applicantId, "documents_only");

      expectRpcSuccess(await record({ token, applicantId, documentId: d0.documentId, status: "failed" }));
      expect((await exportStates(applicantId)).get(d0.documentId)).toBe("failed");

      expectRpcSuccess(await record({ token, applicantId, documentId: d0.documentId, status: "reconciliation_required" }));
      expect((await exportStates(applicantId)).get(d0.documentId)).toBe("reconciliation_required");
    });

    test("a clean failure followed by a success reads exported", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "failed" }));
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "success" }));
      expect((await exportStates(applicantId)).get(documents[0].documentId)).toBe("exported");
    });

    test("evidence for a different Zvoove target does not count as exported for the current one", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "success", resourceId: "999999999" }));
      expect((await exportStates(applicantId)).get(documents[0].documentId)).toBe("not_exported");
    });

    test("state follows the document's own evidence, not the attempt outcome that recorded it", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "success" }));
      expectRpcSuccess(await finalize(token, "failed"));
      expect((await exportStates(applicantId)).get(documents[0].documentId)).toBe("exported");
    });
  });

  describe("per-document idempotency and versions", () => {
    test("an exact version already settled as success cannot be recorded again for the same target/route", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "success" }));
      const duplicate = await record({ token, applicantId, documentId: documents[0].documentId, status: "success" });
      expect(duplicate.error?.code).toBe("23505");
    });

    test("a reconciliation_required version blocks any further settled row for the same key", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "reconciliation_required" }));
      const retry = await record({ token, applicantId, documentId: documents[0].documentId, status: "success" });
      expect(retry.error?.code).toBe("23505");
    });

    test("a clean failed row can be retried, any number of times", async () => {
      const { applicantId, documents } = await exportedApplicant("verified");
      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "failed" }));
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "failed" }));
      expectRpcSuccess(await record({ token, applicantId, documentId: documents[0].documentId, status: "success" }));
    });

    test("a replacement document has its own id: it is not_exported and the exported old version is no longer a current document", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      const uploaded = await uploadRequiredDocumentsForTest(client, applicantId, tracker);
      const original = uploaded[0];

      // Reject and replace the original while the applicant is still in progress.
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: original.documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "unleserlich",
          p_office_branch: "Mannheim",
        }),
      );
      const { data: requirement } = await client.from("applicant_documents").select("requirement_id").eq("id", original.documentId).single();
      const prep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirement!.requirement_id,
          p_original_filename: "replacement.png",
          p_mime_type: "image/png",
          p_file_size: 68,
          p_replaced_document_id: original.documentId,
        }),
      )[0] as { document_id: string; storage_path: string };
      const { uploadTinyFixture } = await import("../../helpers/storage");
      await uploadTinyFixture(client, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      expectRpcSuccess(
        await client.rpc("confirm_document_replacement", {
          p_applicant_id: applicantId,
          p_new_document_id: prep.document_id,
          p_replaced_document_id: original.documentId,
        }),
      );
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: true,
          p_privacy_notice_version: "v1",
        }),
      );
      await officeVerifyDocumentsForTest(client, applicantId, [prep.document_id], officeUserId);
      expectRpcSuccess(await transition(applicantId, "export_ready"));
      expectRpcSuccess(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: personalnummer(),
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000001",
          p_zvoove_office_id: 100,
        }),
      );
      expectRpcSuccess(await finalize(await claimToken(applicantId), "success"));

      const token = await claimToken(applicantId, "documents_only");
      // Evidence recorded against the SUPERSEDED old version must never make the new one look exported.
      await dbPool.query(
        `insert into public.applicant_zvoove_document_exports
           (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, resolved_at)
         select att.id, $2, $3, 'candidate', '300000001', 'GB', 'success', now()
         from public.applicant_zvoove_export_attempts att where att.claim_token = $1`,
        [token, original.documentId, CHECKSUM],
      );

      const states = await exportStates(applicantId);
      expect(states.has(original.documentId)).toBe(false);
      expect(states.get(prep.document_id)).toBe("not_exported");
      // and the new version is independently recordable
      expectRpcSuccess(await record({ token, applicantId, documentId: prep.document_id, status: "success" }));
      expect((await exportStates(applicantId)).get(prep.document_id)).toBe("exported");
    });
  });

  describe("Exportverlauf exposes the attempt scope", () => {
    test("office_get_zvoove_export_attempt returns scope for full and documents_only attempts", async () => {
      const { applicantId } = await exportedApplicant("none");
      const docsToken = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(await finalize(docsToken, "success"));

      const { data: attempts } = await client.from("applicant_zvoove_export_attempts").select("id, scope").eq("applicant_id", applicantId);
      expect(attempts).toHaveLength(2);
      for (const attempt of attempts!) {
        const rows = expectRpcSuccess(
          await client.rpc("office_get_zvoove_export_attempt", { p_attempt_id: attempt.id, p_office_branch: "Mannheim" }),
        ) as Array<{ attempt: { scope: string } }>;
        expect(rows[0].attempt.scope).toBe(attempt.scope);
      }
      expect(new Set(attempts!.map((a) => a.scope))).toEqual(new Set(["full", "documents_only"]));
    });

    test("office_list_export_activity items carry the scope", async () => {
      const { applicantId } = await exportedApplicant("none");
      expectRpcSuccess(await finalize(await claimToken(applicantId, "documents_only"), "success"));
      const rows = expectRpcSuccess(
        await client.rpc("office_list_export_activity", { p_page: 1, p_page_size: 100, p_office_branch: "Mannheim" }),
      ) as Array<{ items: Array<{ kind: string; applicant_id: string; scope: string | null }> }>;
      const mine = rows[0].items.filter((item) => item.kind === "zvoove" && item.applicant_id === applicantId);
      expect(new Set(mine.map((i) => i.scope))).toEqual(new Set(["full", "documents_only"]));
    });

    test("existing attempts read as full (column default)", async () => {
      const { applicantId } = await linkedApplicant("none");
      await claimToken(applicantId);
      const { data } = await client.from("applicant_zvoove_export_attempts").select("scope").eq("applicant_id", applicantId);
      expect(data!.every((row) => row.scope === "full")).toBe(true);
    });

    test("the scope column only allows full and documents_only", async () => {
      const { applicantId } = await linkedApplicant("none");
      await claimToken(applicantId);
      await expect(
        dbPool.query("update public.applicant_zvoove_export_attempts set scope = 'bogus' where applicant_id = $1", [applicantId]),
      ).rejects.toThrow(/applicant_zvoove_export_attempts_scope_check/);
    });
  });

  describe("privileges", () => {
    const FUNCTIONS = [
      "public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid, text)",
      "public.office_get_document_export_states(uuid, public.branch_enum)",
    ];

    test.each(FUNCTIONS)("%s is executable by service_role only", async (signature) => {
      for (const role of ["anon", "authenticated", "public"]) {
        const { rows } = await dbPool.query(
          role === "public"
            ? `select has_function_privilege('public', '${signature}', 'EXECUTE') as has_execute`
            : `select has_function_privilege('${role}', '${signature}', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
      const { rows } = await dbPool.query(`select has_function_privilege('service_role', '${signature}', 'EXECUTE') as has_execute`);
      expect(rows[0].has_execute).toBe(true);
    });

    test("the superseded 3-argument acquire_claim signature no longer exists", async () => {
      const { rows } = await dbPool.query(
        `select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname = 'zvoove_export_acquire_claim'`,
      );
      expect(rows[0].n).toBe(1);
    });

    test("every touched SECURITY DEFINER function pins an empty search_path", async () => {
      const { rows } = await dbPool.query(
        `select p.proname, p.prosecdef, p.proconfig
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname in ('zvoove_export_acquire_claim', 'zvoove_export_finalize_attempt', 'office_transition_applicant_workflow',
                             'office_get_document_export_states', 'office_list_export_activity', 'office_get_zvoove_export_attempt')`,
      );
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        expect(row.prosecdef).toBe(true);
        expect(row.proconfig).toContain('search_path=""');
      }
    });

    test("the CREATE OR REPLACEd functions kept their service_role-only grants", async () => {
      for (const signature of [
        "public.zvoove_export_finalize_attempt(uuid, text, text, text[], text, text)",
        "public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum)",
        "public.office_list_export_activity(integer, integer, public.branch_enum, text)",
        "public.office_get_zvoove_export_attempt(uuid, public.branch_enum)",
      ]) {
        for (const role of ["anon", "authenticated"]) {
          const { rows } = await dbPool.query(`select has_function_privilege('${role}', '${signature}', 'EXECUTE') as has_execute`);
          expect(rows[0].has_execute).toBe(false);
        }
        const { rows } = await dbPool.query(`select has_function_privilege('service_role', '${signature}', 'EXECUTE') as has_execute`);
        expect(rows[0].has_execute).toBe(true);
      }
    });
  });
});
