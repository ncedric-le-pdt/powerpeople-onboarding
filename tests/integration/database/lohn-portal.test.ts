import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeNonEuApplicantProfile,
  createSyntheticApplicant,
  uploadRequiredDocumentsForTest,
  uploadDocumentOfTypeForTest,
  officeVerifyDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";
import { checkLohnAuthorization } from "@/lib/lohn/authorization";
import { checkOfficeAuthorization } from "@/lib/office/authorization";

// Lohn portal database layer (supabase/migrations/20261014090000_lohn_portal.sql):
// authorization, branch isolation, derived Exportiert/Zuletzt/Erledigt state,
// idempotent completion, Lohn rejection reusing the Nachreichung mechanism
// WITHOUT rewriting the Office-verified document, and the narrow extensions
// that let a Lohn-rejected version be replaced.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const REASON = "Das Dokument ist unleserlich.";
const DOC_TYPE = "infection_protection_instruction";
const CHECKSUM_A = "a".repeat(64);

function personalnummer(): string {
  return `${Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)}`;
}

type StateRow = { applicant_id: string; state: string; new_document_count: number };

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn portal — database layer", { timeout: 60_000 }, () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const otherBranchLohnEmail = generateSyntheticLohnEmail();
  const lohnPassword = "Lohn-Test-Password-1!";
  let lohnUserId: string;
  let otherBranchLohnUserId: string;
  let secondLohnUserId: string;
  const secondLohnEmail = generateSyntheticLohnEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password: lohnPassword, fullName: "Lena Lohn" })).userId;
    secondLohnUserId = (
      await ensureTestLohnUser(client, { email: secondLohnEmail, password: lohnPassword, fullName: "Lars Lohn" })
    ).userId;
    otherBranchLohnUserId = (
      await ensureTestLohnUser(client, { email: otherBranchLohnEmail, password: lohnPassword, branch: "Hannover" })
    ).userId;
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
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await deleteTestLohnUser(client, secondLohnEmail);
    await deleteTestLohnUser(client, otherBranchLohnEmail);
  });

  // ---------------------------------------------------------------- fixtures

  type Exported = { applicantId: string; docs: Record<string, string>; requirementIds: Record<string, string> };

  async function recordSuccess(applicantId: string, claimToken: string, documentId: string, resourceId = "300000001") {
    expectRpcSuccess(
      await client.rpc("zvoove_export_record_document_result", {
        p_claim_token: claimToken,
        p_applicant_id: applicantId,
        p_applicant_document_id: documentId,
        p_sha256_checksum: CHECKSUM_A,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: resourceId,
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

  async function acquireClaim(applicantId: string): Promise<string> {
    const rows = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
        p_scope: "documents_only",
      }),
    ) as Array<{ export_claim_token: string }>;
    return rows[0].export_claim_token;
  }

  async function finalize(claimToken: string, status = "success") {
    expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimToken, p_status: status }));
  }

  /** Runs one documents export attempt that records success rows for the given documents. */
  async function exportDocuments(applicantId: string, documentIds: string[], resourceId = "300000001") {
    const token = await acquireClaim(applicantId);
    for (const id of documentIds) await recordSuccess(applicantId, token, id, resourceId);
    await finalize(token, "success");
  }

  /** Submitted applicant, every required document Office-verified, workflow 'exported' and the verified documents exported. */
  async function exportedApplicant(): Promise<Exported> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    // Non-EU: several required document types (infection protection + permits).
    await completeNonEuApplicantProfile(
      client,
      applicantId,
      { residencePermitValidUntil: "2030-01-01", workPermitValidUntil: "2030-01-01" },
      { employmentV2: true },
    );
    const uploaded = await uploadRequiredDocumentsForTest(client, applicantId, tracker);
    // One more Office-verified document of a routed (exportable) type, so a
    // later "additional export" is possible without replacing anything.
    const { data: seeded } = await client
      .from("applicant_document_requirements")
      .select("document_type")
      .eq("applicant_id", applicantId);
    const extraType = (seeded ?? []).map((r) => r.document_type as string).find((t) => t === "residence_permit" || t === "work_permit");
    if (extraType) {
      uploaded.push({ documentId: await uploadDocumentOfTypeForTest(client, applicantId, extraType, tracker), documentType: extraType });
    }
    await officeVerifyDocumentsForTest(client, applicantId, uploaded.map((d) => d.documentId), officeUserId);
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
        p_personalnummer: personalnummer(),
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    // Full export (structured phase) -> workflow 'exported'.
    const full = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
      }),
    ) as Array<{ export_claim_token: string }>;
    const docs: Record<string, string> = {};
    for (const d of uploaded) docs[d.documentType] = d.documentId;
    await recordSuccess(applicantId, full[0].export_claim_token, docs[DOC_TYPE]);
    await finalize(full[0].export_claim_token, "success");

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id, document_type")
      .eq("applicant_id", applicantId);
    const requirementIds: Record<string, string> = {};
    for (const r of reqs ?? []) requirementIds[r.document_type as string] = r.id as string;

    return { applicantId, docs, requirementIds };
  }

  const states = async (userId = lohnUserId) =>
    (await client.rpc("lohn_list_reviews", { p_lohn_user_id: userId, p_state: "exported" })).data as unknown;

  async function stateOf(applicantId: string, userId = lohnUserId): Promise<string> {
    const rows = expectRpcSuccess(
      await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: userId, p_applicant_id: applicantId }),
    ) as StateRow[];
    return rows[0].state;
  }

  async function counts(userId = lohnUserId) {
    const rows = expectRpcSuccess(await client.rpc("lohn_get_review_counts", { p_lohn_user_id: userId })) as Array<{
      exported_count: number;
      recent_count: number;
      completed_count: number;
    }>;
    return rows[0];
  }

  const complete = (applicantId: string, seen: string[], userId = lohnUserId) =>
    client.rpc("lohn_complete_applicant_review", {
      p_lohn_user_id: userId,
      p_applicant_id: applicantId,
      p_acknowledged_document_ids: seen,
    });

  const accept = async (applicantId: string, ...documentIds: string[]) => {
    for (const id of documentIds) {
      expectRpcSuccess(
        await client.rpc("lohn_check_document", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId, p_document_id: id }),
      );
    }
  };

  const reject = (applicantId: string, documentId: string, reason = REASON, userId = lohnUserId) =>
    client.rpc("lohn_reject_document_and_request_replacement", {
      p_lohn_user_id: userId,
      p_applicant_id: applicantId,
      p_document_id: documentId,
      p_rejection_reason: reason,
    });

  type RejectRow = { reminder_id: string | null; should_notify: boolean; rejection_reason: string };
  async function rejectOk(applicantId: string, documentId: string, reason?: string): Promise<RejectRow> {
    return (expectRpcSuccess(await reject(applicantId, documentId, reason)) as RejectRow[])[0];
  }

  async function isOpen(applicantId: string, requirementId: string): Promise<boolean> {
    return expectRpcSuccess(
      await client.rpc("applicant_has_open_document_request", { p_applicant_id: applicantId, p_requirement_id: requirementId }),
    ) as boolean;
  }

  async function docStatus(documentId: string) {
    const { rows } = await dbPool.query(
      "select status, verified_at, reviewed_by, rejected_at, rejected_by from public.applicant_documents where id = $1",
      [documentId],
    );
    return rows[0];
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

  // ------------------------------------------------------ authorization

  describe("lohn_users authorization", () => {
    test("a Lohn user reads only their own row; an Office account is not a Lohn user and vice versa", async () => {
      const anon = createTestAnonClient();
      const { error } = await anon.auth.signInWithPassword({ email: lohnEmail, password: lohnPassword });
      expect(error).toBeNull();
      expect(await checkLohnAuthorization(anon, lohnUserId)).toMatchObject({
        status: "authorized",
        fullName: "Lena Lohn",
        branch: "Mannheim",
      });
      // RLS: another Lohn user's row is invisible.
      expect(await checkLohnAuthorization(anon, secondLohnUserId)).toEqual({ status: "unauthorized" });
      // The same session is not an Office user.
      expect(await checkOfficeAuthorization(anon, lohnUserId)).toEqual({ status: "unauthorized" });
      await anon.auth.signOut();
    });

    test("anon and authenticated roles cannot read lohn_users or the Lohn tables directly", async () => {
      const anon = createTestAnonClient();
      for (const table of ["lohn_users", "lohn_document_checks", "lohn_review_completions", "lohn_acknowledged_documents"]) {
        expectPermissionDenied(await anon.from(table).select("*").limit(1));
      }
      await anon.auth.signInWithPassword({ email: lohnEmail, password: lohnPassword });
      for (const table of ["lohn_document_checks", "lohn_review_completions", "lohn_acknowledged_documents"]) {
        expectPermissionDenied(await anon.from(table).select("*").limit(1));
      }
      expectPermissionDenied(
        await anon.from("lohn_users").insert({ id: lohnUserId, full_name: "x", branch: "Mannheim" }),
      );
      await anon.auth.signOut();
    });

    test("no Lohn RPC is executable by anon or authenticated, and none leaks to PUBLIC", async () => {
      const anon = createTestAnonClient();
      expectPermissionDenied(await anon.rpc("lohn_get_review_counts", { p_lohn_user_id: lohnUserId }));
      await anon.auth.signInWithPassword({ email: lohnEmail, password: lohnPassword });
      expectPermissionDenied(await anon.rpc("lohn_get_review_counts", { p_lohn_user_id: lohnUserId }));
      expectPermissionDenied(
        await anon.rpc("lohn_complete_applicant_review", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: lohnUserId,
          p_acknowledged_document_ids: [],
        }),
      );
      await anon.auth.signOut();

      const { rows } = await dbPool.query(
        `select p.proname,
                p.proconfig,
                p.prosecdef,
                has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
                has_function_privilege('service_role', p.oid, 'EXECUTE') as svc_exec,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                         where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and (p.proname like 'lohn\\_%' or p.proname like 'internal\\_lohn\\_%' or p.proname = 'internal_document_lohn_rejected')`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(11);
      for (const row of rows) {
        expect(row.prosecdef).toBe(true);
        expect(row.proconfig).toContain('search_path=""');
        expect(row.anon_exec).toBe(false);
        expect(row.auth_exec).toBe(false);
        expect(row.public_exec).toBe(false);
        if (row.proname.startsWith("internal_")) {
          expect(row.svc_exec).toBe(false);
        } else {
          expect(row.svc_exec).toBe(true);
        }
      }
    });

    test("an Office user id (or any non-Lohn id) fails closed (42501) on every Lohn RPC", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectPermissionDenied(await client.rpc("lohn_get_review_counts", { p_lohn_user_id: officeUserId }));
      expectPermissionDenied(await client.rpc("lohn_list_reviews", { p_lohn_user_id: officeUserId, p_state: "exported" }));
      expectPermissionDenied(
        await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: officeUserId, p_applicant_id: applicantId }),
      );
      expectPermissionDenied(
        await client.rpc("lohn_get_review_documents", { p_lohn_user_id: officeUserId, p_applicant_id: applicantId }),
      );
      expectPermissionDenied(await complete(applicantId, [], officeUserId));
      expectPermissionDenied(
        await client.rpc("lohn_check_document", {
          p_lohn_user_id: officeUserId,
          p_applicant_id: applicantId,
          p_document_id: docs[DOC_TYPE],
        }),
      );
      expectPermissionDenied(await reject(applicantId, docs[DOC_TYPE], REASON, officeUserId));
      expectPermissionDenied(
        await client.rpc("lohn_get_document_storage_path", {
          p_lohn_user_id: officeUserId,
          p_applicant_id: applicantId,
          p_document_id: docs[DOC_TYPE],
        }),
      );
      expectPermissionDenied(await client.rpc("lohn_get_review_counts", { p_lohn_user_id: null }));
    });
  });

  // ------------------------------------------------------ branch isolation

  describe("branch isolation (derived in the database, never supplied)", () => {
    test("another branch's Lohn user sees nothing and gets 'not found' for every applicant-scoped call", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const own = await counts();
      expect(own.exported_count).toBeGreaterThanOrEqual(1);
      expect((await counts(otherBranchLohnUserId)).exported_count).toBe(0);

      expectRpcError(
        await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: otherBranchLohnUserId, p_applicant_id: applicantId }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("lohn_get_review_documents", { p_lohn_user_id: otherBranchLohnUserId, p_applicant_id: applicantId }),
        "P0002",
      );
      expectRpcError(await complete(applicantId, [docs[DOC_TYPE]], otherBranchLohnUserId), "P0002");
      expectRpcError(
        await client.rpc("lohn_check_document", {
          p_lohn_user_id: otherBranchLohnUserId,
          p_applicant_id: applicantId,
          p_document_id: docs[DOC_TYPE],
        }),
        "P0002",
      );
      expectRpcError(await reject(applicantId, docs[DOC_TYPE], REASON, otherBranchLohnUserId), "P0002");
      expectRpcError(
        await client.rpc("lohn_get_document_storage_path", {
          p_lohn_user_id: otherBranchLohnUserId,
          p_applicant_id: applicantId,
          p_document_id: docs[DOC_TYPE],
        }),
        "P0002",
      );

      // Nothing leaked into the list either, and nothing changed.
      const list = (await states(otherBranchLohnUserId)) as Array<{ items: unknown[]; total_count: number }>;
      expect(Number(list[0].total_count)).toBe(0);
      expect((await docStatus(docs[DOC_TYPE])).status).toBe("verified");
    });

    test("an applicant that is not exported yet is not a Lohn work item", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcError(
        await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
        "P0002",
      );
    });
  });

  // ------------------------------------------------------ state derivation

  describe("Exportiert / Zuletzt / Erledigt", () => {
    test("an exported applicant is Exportiert; completing moves them to Erledigt exactly once (idempotent)", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expect(await stateOf(applicantId)).toBe("exported");

      // T5 gate: the one exported version must be reviewed before completing.
      await accept(applicantId, docs[DOC_TYPE]);
      const first = (expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE]])) as Array<{ changed: boolean; completion_id: string }>)[0];
      expect(first.changed).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");

      const again = (expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE]])) as Array<{ changed: boolean; completion_id: string }>)[0];
      expect(again.changed).toBe(false);
      expect(again.completion_id).toBe(first.completion_id);

      const { rows } = await dbPool.query(
        "select completed_by, branch from public.lohn_review_completions where applicant_id = $1",
        [applicantId],
      );
      expect(rows).toEqual([{ completed_by: lohnUserId, branch: "Mannheim" }]);
    });

    test("concurrent completions by several Lohn users write exactly one completion", async () => {
      const { applicantId, docs } = await exportedApplicant();
      await accept(applicantId, docs[DOC_TYPE]);
      const results = await Promise.all(
        [lohnUserId, secondLohnUserId, lohnUserId, secondLohnUserId].map((u) => complete(applicantId, [docs[DOC_TYPE]], u)),
      );
      const rows = results.map((r) => (expectRpcSuccess(r) as Array<{ changed: boolean }>)[0]);
      expect(rows.filter((r) => r.changed)).toHaveLength(1);
      const { rows: completions } = await dbPool.query(
        "select 1 from public.lohn_review_completions where applicant_id = $1",
        [applicantId],
      );
      expect(completions).toHaveLength(1);
    });

    test("a further document exported BEFORE Lohn completes stays part of the one pending Exportiert item", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const other = Object.entries(docs).find(([type]) => type !== DOC_TYPE);
      expect(other, "fixture needs a second required document type").toBeDefined();

      const recentBefore = (await counts()).recent_count;
      await exportDocuments(applicantId, [other![1]], "300000002");

      expect(await stateOf(applicantId)).toBe("exported");
      const reviews = (await states()) as Array<{ items: Array<{ applicant_id: string }> }>;
      expect(reviews[0].items.filter((i) => i.applicant_id === applicantId)).toHaveLength(1);
      expect((await counts()).recent_count).toBe(recentBefore); // no Zuletzt entry was created

      const documents = expectRpcSuccess(
        await client.rpc("lohn_get_review_documents", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as Array<{ document_id: string; exported_at: string | null }>;
      expect(documents.filter((d) => d.exported_at !== null).map((d) => d.document_id).sort()).toEqual(
        [docs[DOC_TYPE], other![1]].sort(),
      );

      // Completing with everything seen AND reviewed closes the cycle.
      await accept(applicantId, docs[DOC_TYPE], other![1]);
      expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE], other![1]]));
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("after Erledigt, a newly exported document makes it Zuletzt; acknowledging it returns to Erledigt", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const other = Object.entries(docs).find(([type]) => type !== DOC_TYPE)![1];
      await accept(applicantId, docs[DOC_TYPE]);
      expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE]]));
      expect(await stateOf(applicantId)).toBe("completed");

      await exportDocuments(applicantId, [other], "300000002");
      expect(await stateOf(applicantId)).toBe("recent");
      const review = (expectRpcSuccess(
        await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as StateRow[])[0];
      expect(review.new_document_count).toBe(1);

      // A stale page that did not show the new document cannot swallow it:
      // the unchecked new version blocks completion (T5 gate) ...
      expectRpcError(await complete(applicantId, [docs[DOC_TYPE]]), "P0007");
      expect(await stateOf(applicantId)).toBe("recent");

      // ... and once it is reviewed, a page that still does not list it
      // acknowledges nothing for it, so it stays new work until a fresh page completes.
      await accept(applicantId, other);
      const stale = (expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE]])) as Array<{ changed: boolean }>)[0];
      expect(stale.changed).toBe(false);
      expect(await stateOf(applicantId)).toBe("recent");

      const fresh = (expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE], other])) as Array<{ changed: boolean }>)[0];
      expect(fresh.changed).toBe(true);
      expect(await stateOf(applicantId)).toBe("completed");
      const { rows } = await dbPool.query("select 1 from public.lohn_review_completions where applicant_id = $1", [applicantId]);
      expect(rows).toHaveLength(2);
    });

    test("re-exporting an already acknowledged version (retry / other target) does not start a new cycle", async () => {
      const { applicantId, docs } = await exportedApplicant();
      await accept(applicantId, docs[DOC_TYPE]);
      expectRpcSuccess(await complete(applicantId, [docs[DOC_TYPE]]));
      const recentBefore = (await counts()).recent_count;

      await exportDocuments(applicantId, [docs[DOC_TYPE]], "400000009");

      expect(await stateOf(applicantId)).toBe("completed");
      expect((await counts()).recent_count).toBe(recentBefore);
    });

    test("an acknowledgement of a document that belongs to another applicant is ignored", async () => {
      const a = await exportedApplicant();
      const b = await exportedApplicant();
      await accept(a.applicantId, a.docs[DOC_TYPE]);
      expectRpcSuccess(await complete(a.applicantId, [a.docs[DOC_TYPE], b.docs[DOC_TYPE]]));
      expect(await stateOf(b.applicantId)).toBe("exported");
      const { rows } = await dbPool.query(
        "select 1 from public.lohn_acknowledged_documents where applicant_document_id = $1",
        [b.docs[DOC_TYPE]],
      );
      expect(rows).toHaveLength(0);
    });
  });

  // ------------------------------------------------------ Lohn rejection

  describe("Lohn rejection of an exported, Office-verified document", () => {
    test("records the decision and opens Nachreichung WITHOUT rewriting the verified document", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      const x = docs[DOC_TYPE];
      const before = await docStatus(x);
      expect(await isOpen(applicantId, requirementIds[DOC_TYPE])).toBe(false);

      const row = await rejectOk(applicantId, x, `  ${REASON}  `);
      expect(row).toMatchObject({ should_notify: true, rejection_reason: REASON });

      // Office's facts are untouched.
      expect(await docStatus(x)).toEqual(before);
      expect(before.status).toBe("verified");
      const { rows: exportsRows } = await dbPool.query(
        "select status from public.applicant_zvoove_document_exports where applicant_document_id = $1",
        [x],
      );
      expect(exportsRows).toEqual([{ status: "success" }]);

      // Lohn's decision is separate, audited evidence.
      const { rows: checks } = await dbPool.query(
        "select decision, rejection_reason, checked_by, branch from public.lohn_document_checks where applicant_document_id = $1",
        [x],
      );
      expect(checks).toEqual([{ decision: "rejected", rejection_reason: REASON, checked_by: lohnUserId, branch: "Mannheim" }]);

      // The existing Nachreichung mechanism is opened, with Lohn as the source.
      const { rows: reminders } = await dbPool.query(
        "select reminder_type, status, source, sent_by, rejected_document_id, missing_document_types from public.applicant_document_reminders where applicant_id = $1",
        [applicantId],
      );
      expect(reminders).toEqual([
        {
          reminder_type: "office_missing_documents_request",
          status: "claimed",
          source: "lohn",
          sent_by: lohnUserId,
          rejected_document_id: x,
          missing_document_types: [DOC_TYPE],
        },
      ]);
      expect(await isOpen(applicantId, requirementIds[DOC_TYPE])).toBe(true);

      // Office sees who asked, in the existing Kommunikationsverlauf.
      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      ) as Array<{ sent_by_name: string }>;
      expect(history[0].sent_by_name).toBe("Lohn: Lena Lohn");
    });

    test("a reason is mandatory and nothing is written for an invalid one", async () => {
      const { applicantId, docs } = await exportedApplicant();
      expectRpcError(await reject(applicantId, docs[DOC_TYPE], "   "), "P0004");
      expectRpcError(await reject(applicantId, docs[DOC_TYPE], "x".repeat(1001)), "P0004");
      const { rows } = await dbPool.query("select 1 from public.lohn_document_checks where applicant_id = $1", [applicantId]);
      expect(rows).toHaveLength(0);
    });

    test("only an exported, verified, not-yet-rejected version can be checked or rejected", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const notExported = Object.entries(docs).find(([type]) => type !== DOC_TYPE)![1];
      expectRpcError(await reject(applicantId, notExported), "P0003");
      expectRpcError(
        await client.rpc("lohn_check_document", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: applicantId,
          p_document_id: notExported,
        }),
        "P0003",
      );

      // Accepting is idempotent and blocks a later rejection of... nothing: it can still be rejected once.
      const accept = () =>
        client.rpc("lohn_check_document", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: applicantId,
          p_document_id: docs[DOC_TYPE],
        });
      expectRpcSuccess(await accept());
      expectRpcSuccess(await accept());
      const { rows } = await dbPool.query("select decision from public.lohn_document_checks where applicant_id = $1", [applicantId]);
      expect(rows).toEqual([{ decision: "accepted" }]);

      await rejectOk(applicantId, docs[DOC_TYPE]);
      // Once rejected it can no longer be accepted.
      expectRpcError(await accept(), "P0003");
    });

    test("repeated and concurrent rejections create exactly one reminder and one email request", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const results = await Promise.all([1, 2, 3, 4].map(() => reject(applicantId, docs[DOC_TYPE])));
      const rows = results.map((r) => (expectRpcSuccess(r) as RejectRow[])[0]);
      expect(rows.filter((r) => r.should_notify)).toHaveLength(1);
      expect(new Set(rows.map((r) => r.reminder_id)).size).toBe(1);

      const later = await rejectOk(applicantId, docs[DOC_TYPE], "Ein anderer Grund");
      expect(later.should_notify).toBe(false);
      expect(later.rejection_reason).toBe(REASON);
      const { rows: reminders } = await dbPool.query("select 1 from public.applicant_document_reminders where applicant_id = $1", [applicantId]);
      expect(reminders).toHaveLength(1);
    });

    test("failed email: retry claims exactly once, and a replaced version needs no retry", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      const x = docs[DOC_TYPE];
      const row = await rejectOk(applicantId, x);
      expectRpcSuccess(
        await client.rpc("finalize_document_rejection_notification", {
          p_reminder_id: row.reminder_id,
          p_status: "failed",
          p_recovery_token_id: null,
        }),
      );

      const documents = expectRpcSuccess(
        await client.rpc("lohn_get_review_documents", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as Array<{ document_id: string; notification_unsent: boolean }>;
      expect(documents.find((d) => d.document_id === x)!.notification_unsent).toBe(true);

      const retry = () =>
        client.rpc("lohn_retry_rejection_notification", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: applicantId,
          p_document_id: x,
        });
      const first = (expectRpcSuccess(await retry()) as RejectRow[])[0];
      const second = (expectRpcSuccess(await retry()) as RejectRow[])[0];
      expect(first.should_notify).toBe(true);
      expect(second.should_notify).toBe(false);
      expect(first.rejection_reason).toBe(REASON);

      await replaceDocument(applicantId, requirementIds[DOC_TYPE], x);
      expectRpcError(await retry(), "P0003");
    });

    test("is refused while a Zvoove export holds the applicant's claim, and works right after it ends", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const token = await acquireClaim(applicantId);

      expectRpcError(await reject(applicantId, docs[DOC_TYPE]), "P0005");
      const { rows: none } = await dbPool.query("select 1 from public.lohn_document_checks where applicant_id = $1", [applicantId]);
      expect(none).toHaveLength(0);

      await finalize(token, "success");
      await rejectOk(applicantId, docs[DOC_TYPE]);
    });
  });

  // ------------------------------------------------------ replacement flow

  describe("replacement of a Lohn-rejected version", () => {
    test("X is replaced by Y through the existing mechanism, history is preserved and Y re-enters the export", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      const x = docs[DOC_TYPE];
      const requirementId = requirementIds[DOC_TYPE];
      await accept(applicantId, x); // reviewed first; Lohn then changes its mind below
      expectRpcSuccess(await complete(applicantId, [x]));
      await rejectOk(applicantId, x);
      expect(await stateOf(applicantId)).toBe("completed"); // rejecting is not new export activity

      // Office Aktualisierung: waiting for the applicant.
      const queue = () =>
        client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" }).then(
          (r) => expectRpcSuccess(r) as Array<{ applicant_id: string; needs_review: boolean; documents: Array<{ state: string; document_type: string; reason: string }> }>,
        );
      let entry = (await queue()).find((q) => q.applicant_id === applicantId);
      expect(entry?.needs_review).toBe(false);
      expect(entry?.documents.filter((d) => d.document_type === DOC_TYPE)).toEqual([expect.objectContaining({ document_type: DOC_TYPE, state: "waiting", reason: "rejected_by_lohn" })]);

      // The applicant uploads Y (prepare + replacement) — allowed only because X is Lohn-rejected.
      const y = await replaceDocument(applicantId, requirementId, x);

      // X: Office-verified, exported, Lohn-rejected, then superseded. All of it is still on record.
      const xRow = await docStatus(x);
      expect(xRow.status).toBe("superseded");
      expect(xRow.verified_at).not.toBeNull();
      expect(xRow.reviewed_by).toBe(officeUserId);
      const { rows: xExports } = await dbPool.query(
        "select 1 from public.applicant_zvoove_document_exports where applicant_document_id = $1 and status = 'success'",
        [x],
      );
      expect(xExports).toHaveLength(1);
      const { rows: xChecks } = await dbPool.query(
        "select decision from public.lohn_document_checks where applicant_document_id = $1",
        [x],
      );
      expect(xChecks).toEqual([{ decision: "rejected" }]);

      // Aktualisierung now asks Office to review the Nachreichung.
      entry = (await queue()).find((q) => q.applicant_id === applicantId);
      expect(entry?.needs_review).toBe(true);

      // Office verifies Y; Y — not X — is the exportable current version.
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: y,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      const current = expectRpcSuccess(
        await client.rpc("office_get_applicant_documents", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      ) as Array<{ document_id: string | null; document_type: string; status: string }>;
      const currentForType = current.filter((d) => d.document_type === DOC_TYPE);
      expect(currentForType).toEqual([expect.objectContaining({ document_id: y, status: "verified" })]);
      expect(await stateOf(applicantId)).toBe("completed"); // not exported yet

      // Office exports Y -> Lohn sees new activity (Zuletzt) for X's replacement only.
      await exportDocuments(applicantId, [y], "300000001");
      expect(await stateOf(applicantId)).toBe("recent");
      const review = (expectRpcSuccess(
        await client.rpc("lohn_get_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as StateRow[])[0];
      expect(review.new_document_count).toBe(1);

      // Lohn sees both versions with their Zvoove references.
      const lohnDocs = expectRpcSuccess(
        await client.rpc("lohn_get_review_documents", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      ) as Array<{ document_id: string; is_current: boolean; status: string; lohn_decision: string | null; zvoove_contact_id: number | null }>;
      const xDoc = lohnDocs.find((d) => d.document_id === x)!;
      const yDoc = lohnDocs.find((d) => d.document_id === y)!;
      expect(xDoc).toMatchObject({ is_current: false, status: "superseded", lohn_decision: "rejected" });
      expect(xDoc.zvoove_contact_id).not.toBeNull();
      expect(yDoc).toMatchObject({ is_current: true, status: "verified", lohn_decision: null });
    });

    test("a racing export of the rejected version X (older evidence) never creates Zuletzt activity", async () => {
      const { applicantId, docs } = await exportedApplicant();
      const x = docs[DOC_TYPE];
      await accept(applicantId, x);
      expectRpcSuccess(await complete(applicantId, [x]));
      await rejectOk(applicantId, x);
      // Worst case the guard missed: X is exported to another target after the rejection.
      await exportDocuments(applicantId, [x], "500000001");
      expect(await stateOf(applicantId)).toBe("completed");
    });

    test("a verified document with NO Lohn rejection behaves exactly as before", async () => {
      const { applicantId, docs, requirementIds } = await exportedApplicant();
      const x = docs[DOC_TYPE];
      const fixture = tinyPngFixture();
      const replace = () =>
        client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementIds[DOC_TYPE],
          p_original_filename: fixture.filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: x,
        });
      expectRpcError(await replace(), "P0003");
      expectRpcError(await client.rpc("supersede_document", { p_applicant_id: applicantId, p_document_id: x }), "P0003");
      expect(await isOpen(applicantId, requirementIds[DOC_TYPE])).toBe(false);
      expect((await docStatus(x)).status).toBe("verified");

      const completion = expectRpcSuccess(await client.rpc("get_document_completion", { p_applicant_id: applicantId })) as Array<{
        is_complete: boolean;
      }>;
      expect(completion[0].is_complete).toBe(true);
    });

    test("a Lohn-rejected version no longer counts as complete or as a used file slot", async () => {
      const { applicantId, docs } = await exportedApplicant();
      await rejectOk(applicantId, docs[DOC_TYPE]);
      const completion = expectRpcSuccess(await client.rpc("get_document_completion", { p_applicant_id: applicantId })) as Array<{
        is_complete: boolean;
        completed_required_count: number;
        required_count: number;
      }>;
      expect(completion[0].is_complete).toBe(false);
      expect(Number(completion[0].completed_required_count)).toBe(Number(completion[0].required_count) - 1);
    });
  });
});
