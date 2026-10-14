import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { ensureReceiptRolloutActive } from "../../helpers/receipt-rollout";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createExportedApplicantForTest } from "../../helpers/lohn-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { acquireDocumentsOnlyClaim, createSubmittedApplicant, deleteReceiptExportEvidence } from "../../helpers/receipt-fixtures";

// EIN-02 corrections: erasure integration point, rollout boundary for historical submissions, receipt
// exports in the Exportverlauf, and recovery-sweep safety. Synthetic data only.

vi.mock("server-only", () => ({}));
const faults = { removeFails: false };
let testClient: SupabaseClient;
function wrapped(): SupabaseClient {
  return new Proxy(testClient, {
    get(target, prop) {
      if (prop === "storage") {
        return {
          from: (bucket: string) => {
            const real = target.storage.from(bucket) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return new Proxy(real, {
              get(inner, method: string) {
                if (method === "remove" && faults.removeFails) return async () => ({ data: null, error: { message: "injected" } });
                return inner[method].bind(inner);
              },
            });
          },
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => wrapped() }));

const { generateSubmissionReceipt, runReceiptRecovery, RECEIPT_BUCKET } = await import("@/lib/receipt/receipt-service");
const { eraseApplicantWithStorage } = await import("@/lib/receipt/receipt-erasure");
const officeService = await import("@/lib/office/submission-receipt-service");
const history = await import("@/lib/office/zvoove-export-history-service");

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("receipt corrections (EIN-02)", { timeout: 120_000 }, () => {
  let pool: Pool;
  let anon: SupabaseClient;
  const tracker = new TestApplicantTracker();
  const email = generateSyntheticOfficeEmail();
  const hannoverEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let hannoverUserId: string;

  beforeAll(async () => {
    testClient = createTestServiceRoleClient();
    await ensureReceiptRolloutActive(testClient);
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(testClient, { email, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    hannoverUserId = (await ensureTestOfficeUser(testClient, { email: hannoverEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });
  beforeEach(() => {
    faults.removeFails = false;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteReceiptExportEvidence(pool, tracker.getTrackedApplicantIds());
    await pool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [tracker.getTrackedApplicantIds()],
    );
    await tracker.cleanup(testClient, pool);
  });
  afterAll(async () => {
    await deleteTestOfficeUser(testClient, email);
    await deleteTestOfficeUser(testClient, hannoverEmail);
    await pool.end();
  });

  const objects = async (id: string) =>
    (await pool.query("select name from storage.objects where bucket_id = $1 and name like $2", [RECEIPT_BUCKET, `${id}/%`])).rowCount;
  const applicantExists = async (id: string) => (await pool.query("select 1 from public.applicants where id = $1", [id])).rowCount === 1;

  /** Makes the submission historical: created before the rollout boundary (immutable evidence, so triggers are bypassed in one session). */
  async function makeHistorical(id: string) {
    const c = await pool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query(
        "update public.applicant_submissions set created_at = (select active_since from public.submission_receipt_rollout) - interval '1 day' where applicant_id = $1",
        [id],
      );
    } finally {
      await c.query("reset session_replication_role");
      c.release();
    }
  }

  // ------------------------------------------------------------------------------------------
  describe("erasure", () => {
    test("authorized erasure removes receipt and document objects, the receipt row and the snapshot with the applicant", async () => {
      const a = await createSubmittedApplicant(testClient, tracker, { documents: ["infection_protection_instruction"] });
      expect((await generateSubmissionReceipt(a.applicantId)).status).toBe("finalized");
      const docPaths = (await pool.query("select storage_path from public.applicant_documents where applicant_id = $1", [a.applicantId])).rows.map((r) => r.storage_path);
      expect(await objects(a.applicantId)).toBe(1);

      expect(await eraseApplicantWithStorage(a.applicantId)).toEqual({ status: "erased" });

      expect(await applicantExists(a.applicantId)).toBe(false);
      expect(await objects(a.applicantId)).toBe(0); // no orphaned receipt
      expect((await pool.query("select 1 from storage.objects where bucket_id = 'applicant-documents' and name = any($1)", [docPaths])).rowCount).toBe(0);
      for (const t of ["submission_receipts", "applicant_submissions"]) {
        expect((await pool.query(`select 1 from public.${t} where applicant_id = $1`, [a.applicantId])).rowCount).toBe(0);
      }
    });

    test("a storage cleanup failure aborts: nothing is deleted from the database", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      faults.removeFails = true;
      expect(await eraseApplicantWithStorage(a.applicantId)).toEqual({ status: "storage_cleanup_failed" });
      faults.removeFails = false;
      expect(await applicantExists(a.applicantId)).toBe(true);
      expect(await objects(a.applicantId)).toBe(1);
      expect((await pool.query("select status from public.submission_receipts where applicant_id = $1", [a.applicantId])).rows[0].status).toBe("finalized");
    });

    test("the database itself refuses to delete an applicant whose private objects remain", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      expectRpcError(await testClient.rpc("delete_applicant_after_storage_cleanup", { p_applicant_id: a.applicantId }), "P0003");
      expect(await applicantExists(a.applicantId)).toBe(true);
      expectRpcError(await testClient.rpc("delete_applicant_after_storage_cleanup", { p_applicant_id: randomUUID() }), "P0002");
    });

    test("unauthorized callers cannot erase anything", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      expectPermissionDenied(await anon.rpc("delete_applicant_after_storage_cleanup", { p_applicant_id: a.applicantId }));
      expect(await applicantExists(a.applicantId)).toBe(true);
    });

    test("export evidence blocks erasure BEFORE any object is removed", async () => {
      const exported = await createExportedApplicantForTest(testClient, tracker, officeUserId, { eu: true });
      await generateSubmissionReceipt(exported.applicantId);
      const result = await eraseApplicantWithStorage(exported.applicantId);
      expect(result).toEqual({ status: "blocked_by_export_evidence" });
      expect(await applicantExists(exported.applicantId)).toBe(true);
      expect(await objects(exported.applicantId)).toBe(1);
    });

    test("immutability is unchanged: a finalized receipt still cannot be deleted or updated directly", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      await expect(pool.query("delete from public.submission_receipts where applicant_id = $1", [a.applicantId])).rejects.toMatchObject({ code: "P0003" });
      await expect(pool.query("delete from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("rollout boundary", () => {
    test("activation is explicit, records the actual time, is idempotent and the boundary can never move", async () => {
      const first = expectRpcSuccess(await testClient.rpc("activate_receipt_rollout")) as { active_since: string; activated_now: boolean }[];
      const second = expectRpcSuccess(await testClient.rpc("activate_receipt_rollout")) as { active_since: string; activated_now: boolean }[];
      expect(second[0].active_since).toBe(first[0].active_since);
      expect(second[0].activated_now).toBe(false);
      const { rows } = await pool.query("select active_since, created_at from public.submission_receipt_rollout");
      expect(rows).toHaveLength(1);
      expect(rows[0].active_since.getTime()).toBeLessThanOrEqual(Date.now());
      expect(rows[0].active_since.getTime()).toBe(rows[0].created_at.getTime());
      expect(new Date(expectRpcSuccess(await testClient.rpc("receipt_rollout_status")) as unknown as string).getTime()).toBe(rows[0].active_since.getTime());
      await expect(pool.query("update public.submission_receipt_rollout set active_since = now()")).rejects.toMatchObject({ code: "P0003" });
      await expect(pool.query("delete from public.submission_receipt_rollout")).rejects.toMatchObject({ code: "P0003" });
      await expect(pool.query("insert into public.submission_receipt_rollout (active_since) values (now())")).rejects.toBeDefined();
      expectPermissionDenied(await anon.rpc("activate_receipt_rollout"));
      expectPermissionDenied(await anon.rpc("receipt_rollout_status"));
    });

    test("migration before cutover: with no boundary NOTHING is eligible; activation then makes only later submissions eligible", async () => {
      const before = await createSubmittedApplicant(testClient, tracker);
      const c = await pool.connect();
      try {
        // Rolled back at the end: other suites keep their activated database.
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query("delete from public.submission_receipt_rollout");
        await c.query("reset session_replication_role");
        const state = async (id: string) => (await c.query("select public.internal_receipt_generation_allowed(s.id) as ok from public.applicant_submissions s where s.applicant_id = $1", [id])).rows[0].ok;
        expect(await state(before.applicantId)).toBe(false);
        expect((await c.query("select count(*)::int n from public.list_submission_receipts_needing_generation(50, $1::uuid[])", [[before.applicantId]])).rows[0].n).toBe(0);
        expect((await c.query("select outcome from public.claim_submission_receipt_generation($1, true)", [before.applicantId])).rows[0].outcome).toBe("historical_not_authorized");
        expect((await c.query("select public.receipt_rollout_status() as s")).rows[0].s).toBeNull();

        const act = (await c.query("select active_since, activated_now from public.activate_receipt_rollout()")).rows[0];
        expect(act.activated_now).toBe(true);
        // activation did not make the earlier submission eligible
        expect(await state(before.applicantId)).toBe(false);
        expect((await c.query("select outcome from public.claim_submission_receipt_generation($1, true)", [before.applicantId])).rows[0].outcome).toBe("historical_not_authorized");
      } finally {
        await c.query("rollback");
        c.release();
      }
    });

    test("a submission after the boundary is processed automatically", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      const summary = await runReceiptRecovery({ applicantIds: [a.applicantId] });
      expect(summary.finalized).toBe(1);
    });

    test("a historical snapshot-holder is never processed automatically, by the sweep or by any claim", async () => {
      const confirmed = await createSubmittedApplicant(testClient, tracker);
      const legacy = await createSubmittedApplicant(testClient, tracker, { evidence: "legacy" });
      for (const a of [confirmed, legacy]) await makeHistorical(a.applicantId);

      const ids = [confirmed.applicantId, legacy.applicantId];
      const { data } = await testClient.rpc("list_submission_receipts_needing_generation", { p_limit: 50, p_applicant_ids: ids });
      expect(data).toEqual([]);
      expect(await runReceiptRecovery({ applicantIds: ids })).toMatchObject({ due: 0, finalized: 0 });
      for (const a of [confirmed, legacy]) {
        expect(await generateSubmissionReceipt(a.applicantId)).toEqual({ status: "historical_not_authorized" });
        expect(await generateSubmissionReceipt(a.applicantId, { manual: true })).toEqual({ status: "historical_not_authorized" });
        expect((await pool.query("select 1 from public.submission_receipts where applicant_id = $1", [a.applicantId])).rowCount).toBe(0);
        expect(await objects(a.applicantId)).toBe(0);
        expect((await officeService.getOfficeSubmissionReceipt(a.applicantId, "Mannheim"))?.state).toBe("not_available");
        expect(await officeService.retryOfficeReceiptGeneration(a.applicantId, "Mannheim")).toMatchObject({ success: false });
      }
    });

    test("a separate, recorded, branch-checked decision enables one historical applicant (legacy evidence stays labelled legacy)", async () => {
      const legacy = await createSubmittedApplicant(testClient, tracker, { evidence: "legacy" });
      const other = await createSubmittedApplicant(testClient, tracker);
      await makeHistorical(legacy.applicantId);
      await makeHistorical(other.applicantId);
      const authorize = (id: string, user: string, reason: string) =>
        testClient.rpc("authorize_historical_receipt_generation", { p_applicant_id: id, p_authorized_by: user, p_reason: reason });

      expectRpcError(await authorize(legacy.applicantId, hannoverUserId, "Fachlich freigegeben"), "P0002"); // wrong branch
      expectRpcError(await authorize(legacy.applicantId, officeUserId, "kurz"), "P0004");
      expect((await authorize(legacy.applicantId, officeUserId, "Fachlich freigegeben, Ticket 4711")).error).toBeNull();
      expectPermissionDenied(await anon.rpc("authorize_historical_receipt_generation", { p_applicant_id: other.applicantId, p_authorized_by: officeUserId, p_reason: "Fachlich freigegeben" }));

      const { rows } = await pool.query("select authorized_by, reason from public.submission_receipt_historical_authorizations where applicant_id = $1", [legacy.applicantId]);
      expect(rows).toEqual([{ authorized_by: officeUserId, reason: "Fachlich freigegeben, Ticket 4711" }]);
      await expect(pool.query("update public.submission_receipt_historical_authorizations set reason = 'x'")).rejects.toMatchObject({ code: "P0003" });

      expect((await officeService.getOfficeSubmissionReceipt(legacy.applicantId, "Mannheim"))?.state).toBe("pending");
      expect((await officeService.getOfficeSubmissionReceipt(other.applicantId, "Mannheim"))?.state).toBe("not_available");
      expect(await officeService.retryOfficeReceiptGeneration(legacy.applicantId, "Mannheim")).toEqual({ success: true, state: "finalized" });
      expect((await officeService.getOfficeSubmissionReceipt(legacy.applicantId, "Mannheim"))?.evidenceLevel).toBe("legacy_unconfirmed");
      expect(await generateSubmissionReceipt(other.applicantId)).toEqual({ status: "historical_not_authorized" });
    });

    test("an applicant without snapshot can neither be authorized nor generated", async () => {
      const { createSyntheticApplicant, saveValidPersonalData } = await import("../../helpers/applicant-fixtures");
      const c = await createSyntheticApplicant(testClient);
      tracker.track(c.applicantId);
      await saveValidPersonalData(testClient, c.applicantId);
      expectRpcError(
        await testClient.rpc("authorize_historical_receipt_generation", { p_applicant_id: c.applicantId, p_authorized_by: officeUserId, p_reason: "Fachlich freigegeben" }),
        "P0003",
      );
      expect(await generateSubmissionReceipt(c.applicantId)).toEqual({ status: "no_submission" });
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("Exportverlauf", () => {
    test("receipt exports appear individually in the per-applicant history and the attempt details, with status, route and times", async () => {
      const exported = await createExportedApplicantForTest(testClient, tracker, officeUserId, { eu: true });
      await generateSubmissionReceipt(exported.applicantId);
      const receiptId = (await pool.query("select id, pdf_sha256 from public.submission_receipts where applicant_id = $1", [exported.applicantId])).rows[0];
      const token = await acquireDocumentsOnlyClaim(testClient, exported.applicantId, officeUserId);
      const record = (status: string, extra: Record<string, unknown> = {}) =>
        testClient.rpc("zvoove_export_record_receipt_result", {
          p_claim_token: token, p_applicant_id: exported.applicantId, p_submission_receipt_id: receiptId.id,
          p_sha256_checksum: receiptId.pdf_sha256, p_resolved_resource_type: "candidate", p_resolved_resource_id: "300000001",
          p_document_route: "PE", p_status: status, ...extra,
        });
      expect((await record("reconciliation_required", { p_error_code: "server_error", p_error_http_status: 500, p_failure_stage: "file_upload" })).error).toBeNull();
      await testClient.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "partial_success" });

      const entries = await history.getOfficeApplicantZvooveExportHistory(exported.applicantId, "Mannheim");
      const docs = entries.flatMap((e) => e.documents).filter((d) => d.documentTypeLabel === "Einreichungsnachweis");
      expect(docs).toHaveLength(1);
      expect(docs[0]).toMatchObject({ route: "PE", status: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500 });
      expect(docs[0].createdAt).toBeTruthy();
      expect(entries.flatMap((e) => e.documents).some((d) => d.documentTypeLabel === "Unbekanntes Dokument")).toBe(false);

      const attemptId = entries.find((e) => e.documents.some((d) => d.documentTypeLabel === "Einreichungsnachweis"))!.attemptId;
      const details = await history.getOfficeZvooveExportAttemptDetails(attemptId, "Mannheim");
      const detail = details.documents.find((d) => d.documentTypeLabel === "Einreichungsnachweis");
      expect(detail).toMatchObject({ route: "PE", status: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500 });
      expect(detail?.createdAt).toBeTruthy();
      // the applicant's own documents are still listed, with their own labels
      expect(details.documents.length).toBeGreaterThanOrEqual(1);
      await expect(history.getOfficeZvooveExportAttemptDetails(attemptId, "Hannover")).rejects.toThrow();
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("recovery sweep safety", () => {
    test("concurrent sweeps never double-generate: one finalized receipt and one object per applicant", async () => {
      const applicants = await Promise.all([1, 2, 3].map(() => createSubmittedApplicant(testClient, tracker)));
      const ids = applicants.map((a) => a.applicantId);
      const runs = await Promise.all([1, 2, 3, 4].map(() => runReceiptRecovery({ applicantIds: ids })));
      expect(runs.reduce((n, r) => n + r.finalized, 0)).toBe(3);
      for (const id of ids) {
        expect(await objects(id)).toBe(1);
        expect((await pool.query("select count(*)::int n from public.submission_receipts where applicant_id = $1 and status = 'finalized'", [id])).rows[0].n).toBe(1);
      }
      const again = await runReceiptRecovery({ applicantIds: ids });
      expect(again).toMatchObject({ due: 0, finalized: 0 }); // finalized receipts are never regenerated
    });

    test("batch size and execution time are bounded", async () => {
      const applicants = await Promise.all([1, 2, 3].map(() => createSubmittedApplicant(testClient, tracker)));
      const ids = applicants.map((a) => a.applicantId);
      const limited = await runReceiptRecovery({ applicantIds: ids, limit: 2 });
      expect(limited.due).toBe(2);
      const timeBoxed = await runReceiptRecovery({ applicantIds: ids, budgetMs: 0 });
      expect(timeBoxed.finalized).toBe(0);
      expect(timeBoxed.skipped).toBe(timeBoxed.due);
      const { data } = await testClient.rpc("list_submission_receipts_needing_generation", { p_limit: 100000, p_applicant_ids: ids });
      expect((data as unknown[]).length).toBeLessThanOrEqual(50);
    });
  });
});
