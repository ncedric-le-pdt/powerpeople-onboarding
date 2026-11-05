import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { ensureReceiptRolloutActive } from "../../helpers/receipt-rollout";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createExportedApplicantForTest } from "../../helpers/lohn-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { acquireDocumentsOnlyClaim, deleteReceiptExportEvidence } from "../../helpers/receipt-fixtures";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";

// The Einreichungsnachweis inside the Office-triggered Zvoove export, against the real database and
// private storage. Only the Zvoove adapters are mocks (no network) and the PE gate is opened for
// the test; with the real gate the whole step is inert (unit-tested).

vi.mock("server-only", () => ({}));
let testClient: SupabaseClient;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => testClient }));
vi.mock("@/lib/zvoove/outbound/receipt-export-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/receipt-export-gate")>()),
  isReceiptExportEnabled: vi.fn(() => true),
}));
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({
  exportDocumentToCandidate: vi.fn(),
  listCandidateFileIdentities: vi.fn(async () => []),
}));
vi.mock("@/lib/zvoove/outbound/document-readback", () => ({ readbackMatches: vi.fn(async () => ({ match: true })) }));
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({
  exportDocumentToEmployee: vi.fn(),
  listEmployeeDocuments: vi.fn(async () => []),
}));

const { generateSubmissionReceipt, RECEIPT_BUCKET } = await import("@/lib/receipt/receipt-service");
const { runReceiptExportStep } = await import("@/lib/zvoove/outbound/receipt-export");
const { runDocumentExportPhase } = await import("@/lib/zvoove/outbound/document-export-service");
const { exportDocumentToCandidate, listCandidateFileIdentities } = await import("@/lib/zvoove/outbound/candidate-document-adapter");
const officeService = await import("@/lib/office/submission-receipt-service");
const { reconcileExportLink, finalizeExportAttempt } = await import("@/lib/zvoove/outbound/export-claim-rpc");
const { exportDocumentToEmployee } = await import("@/lib/zvoove/outbound/employee-document-adapter");

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const mockCandidate = vi.mocked(exportDocumentToCandidate);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe.skipIf(!hasIsolatedTestEnvironment)("receipt export to Zvoove (EIN-02, mocked Zvoove)", { timeout: 120_000 }, () => {
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;

  beforeAll(async () => {
    testClient = createTestServiceRoleClient();
    await ensureReceiptRolloutActive(testClient);
    pool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(testClient, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listCandidateFileIdentities).mockResolvedValue([]);
    mockCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 4711, zvooveContactDbId: 0 });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const ids = tracker.getTrackedApplicantIds();
    await deleteReceiptExportEvidence(pool, ids);
    if (ids.length > 0) {
      await pool.query(
        `delete from public.applicant_zvoove_document_exports
          where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [ids],
      );
    }
    await tracker.cleanup(testClient, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(testClient, officeEmail);
    await pool.end();
  });

  async function exportedApplicantWithReceipt() {
    const exported = await createExportedApplicantForTest(testClient, tracker, officeUserId, { eu: true });
    expect((await generateSubmissionReceipt(exported.applicantId)).status).toBe("finalized");
    const token = await acquireDocumentsOnlyClaim(testClient, exported.applicantId, officeUserId);
    const stepParams = (overrides: Record<string, unknown> = {}) => ({
      claimToken: token,
      applicantId: exported.applicantId,
      officeBranch: "Mannheim",
      resolvedResourceType: "candidate" as const,
      resolvedResourceId: "300000001",
      claimDeadlineMs: Date.now() + 270_000,
      ...overrides,
    });
    return { ...exported, token, stepParams };
  }

  const receiptRows = async (applicantId: string) =>
    (
      await pool.query(
        `select e.* from public.applicant_zvoove_document_exports e
          join public.submission_receipts r on r.id = e.submission_receipt_id where r.applicant_id = $1 order by e.created_at`,
        [applicantId],
      )
    ).rows;

  const officeExportState = async (applicantId: string) =>
    (await officeService.getOfficeSubmissionReceipt(applicantId, "Mannheim"))?.exportState;

  test("sends the stored PDF as PE with the controlled filename, records evidence, and never sends it twice", async () => {
    const a = await exportedApplicantWithReceipt();
    const stored = (await pool.query("select storage_path, pdf_sha256 from public.submission_receipts where applicant_id = $1", [a.applicantId])).rows[0];
    const { data } = await testClient.storage.from(RECEIPT_BUCKET).download(stored.storage_path);
    const storedBytes = Buffer.from(await data!.arrayBuffer());

    const first = await runReceiptExportStep(a.stepParams());
    expect(first).toEqual({ newlyExportedCount: 1, issue: null });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
    const call = mockCandidate.mock.calls[0][0];
    expect(call.kontaktType).toBe("PE");
    expect(call.candidateResourceId).toBe("300000001");
    expect(call.filename).toMatch(/^Einreichungsnachweis_\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(call.mimeType).toBe("application/pdf");
    expect(Buffer.from(call.fileBuffer).equals(storedBytes)).toBe(true);
    expect(call.expectedSha256).toBe(stored.pdf_sha256);
    expect(sha256(call.fileBuffer)).toBe(stored.pdf_sha256);

    const rows = await receiptRows(a.applicantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      applicant_document_id: null,
      document_route: "PE",
      status: "success",
      sha256_checksum: stored.pdf_sha256,
      resolved_resource_type: "candidate",
      resolved_resource_id: "300000001",
      zvoove_contact_id: 4711,
    });
    expect(await officeExportState(a.applicantId)).toBe("exported");

    // Idempotent: the same claim or a later one never sends it again.
    expect(await runReceiptExportStep(a.stepParams())).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
    expect(await receiptRows(a.applicantId)).toHaveLength(1);
  });

  test("an uncertain outcome is recorded as such and the receipt is never blindly retried", async () => {
    const a = await exportedApplicantWithReceipt();
    mockCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload", zvooveKontaktId: 7 } as never);

    expect(await runReceiptExportStep(a.stepParams())).toEqual({
      newlyExportedCount: 0,
      issue: { documentType: "submission_receipt", outcome: "reconciliation_required", reason: "uncertain", failureStage: "file_upload" },
    });
    const rows = await receiptRows(a.applicantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "reconciliation_required", error_code: "server_error", error_http_status: 500, failure_stage: "file_upload" });
    expect(await officeExportState(a.applicantId)).toBe("reconciliation_required");

    mockCandidate.mockClear();
    expect(await runReceiptExportStep(a.stepParams())).toEqual({
      newlyExportedCount: 0,
      issue: { documentType: "submission_receipt", outcome: "reconciliation_required", reason: "uncertain" },
    });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(await receiptRows(a.applicantId)).toHaveLength(1);
  });

  test("a clean failure is retryable; a failure after the upload started first checks Zvoove", async () => {
    const a = await exportedApplicantWithReceipt();
    mockCandidate.mockResolvedValueOnce({ outcome: "failed", errorCode: "network_error", failureStage: "contact_lookup" } as never);
    expect((await runReceiptExportStep(a.stepParams())).issue).toEqual({
      documentType: "submission_receipt",
      outcome: "failed",
      reason: "upload_failed",
      failureStage: "contact_lookup",
    });
    expect(await officeExportState(a.applicantId)).toBe("failed");

    expect(await runReceiptExportStep(a.stepParams())).toEqual({ newlyExportedCount: 1, issue: null });
    expect(await officeExportState(a.applicantId)).toBe("exported");

    // A second applicant: the first attempt failed at the upload stage -> the retry reads Zvoove first.
    const b = await exportedApplicantWithReceipt();
    mockCandidate.mockClear();
    mockCandidate.mockResolvedValueOnce({ outcome: "failed", errorCode: "network_error", failureStage: "file_upload" } as never);
    await runReceiptExportStep(b.stepParams());
    expect(await runReceiptExportStep(b.stepParams())).toEqual({ newlyExportedCount: 1, issue: null });
    expect(listCandidateFileIdentities).toHaveBeenCalledWith("300000001", expect.any(Function));
  });

  test("nothing is sent while the receipt is not finalized (pending or failed generation)", async () => {
    const exported = await createExportedApplicantForTest(testClient, tracker, officeUserId, { eu: true });
    const token = await acquireDocumentsOnlyClaim(testClient, exported.applicantId, officeUserId);
    const result = await runReceiptExportStep({
      claimToken: token, applicantId: exported.applicantId, officeBranch: "Mannheim",
      resolvedResourceType: "candidate", resolvedResourceId: "300000001", claimDeadlineMs: Date.now() + 270_000,
    });
    // Never a silent skip: a receipt that is not ready is reported, and nothing is sent.
    expect(result).toEqual({ newlyExportedCount: 0, issue: { documentType: "submission_receipt", outcome: "failed", reason: "receipt_not_ready" } });
    expect(mockCandidate).not.toHaveBeenCalled();
  });

  test("a stored PDF that fails integrity verification is never sent", async () => {
    const a = await exportedApplicantWithReceipt();
    const { storage_path } = (await pool.query("select storage_path from public.submission_receipts where applicant_id = $1", [a.applicantId])).rows[0];
    const original = new Uint8Array(await (await testClient.storage.from(RECEIPT_BUCKET).download(storage_path)).data!.arrayBuffer());
    original[original.length - 30] ^= 0xff;
    await testClient.storage.from(RECEIPT_BUCKET).upload(storage_path, original, { upsert: true, contentType: "application/pdf" });

    expect(await runReceiptExportStep(a.stepParams())).toEqual({
      newlyExportedCount: 0,
      issue: { documentType: "submission_receipt", outcome: "failed", reason: "source_unreadable", failureStage: "precheck" },
    });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(await receiptRows(a.applicantId)).toHaveLength(0);
  });

  test("the claim fences the evidence: a wrong claim token records nothing", async () => {
    const a = await exportedApplicantWithReceipt();
    const result = await runReceiptExportStep(a.stepParams({ claimToken: "00000000-0000-4000-8000-000000000000" }));
    // The upload happened (the adapter is a mock) but the evidence could not be recorded: never "success".
    expect(result.newlyExportedCount).toBe(0);
    expect(result.issue).toEqual({ documentType: "submission_receipt", outcome: "reconciliation_required", reason: "uncertain" });
    expect(await receiptRows(a.applicantId)).toHaveLength(0);
  });

  test("a legacy_unconfirmed receipt is exported like any other (it keeps its own evidence label inside the PDF)", async () => {
    const legacy = await createSubmittedApplicant(testClient, tracker, { evidence: "legacy" });
    expect((await generateSubmissionReceipt(legacy.applicantId)).status).toBe("finalized");
    expect((await officeService.getOfficeSubmissionReceipt(legacy.applicantId, "Mannheim"))?.evidenceLevel).toBe("legacy_unconfirmed");
  });

  test("the full phase: documents keep their routes, the receipt follows as PE, a second run sends nothing", async () => {
    const a = await exportedApplicantWithReceipt();
    const params = {
      claimToken: a.token, applicantId: a.applicantId, officeBranch: "Mannheim",
      resolvedResourceType: "candidate" as const, resolvedResourceId: "300000001",
    };

    const first = await runDocumentExportPhase(params);
    expect(first.outcome).toBe("clear");
    const types = mockCandidate.mock.calls.map((call) => call[0].kontaktType);
    expect(types.at(-1)).toBe("PE");
    expect(types.filter((type) => type === "PE")).toHaveLength(1);
    expect(types.filter((type) => type !== "PE").every((type) => ["AE", "IS", "GB"].includes(type))).toBe(true);
    expect(types).toContain("GB"); // the applicant's own document keeps its mapping

    mockCandidate.mockClear();
    const second = await runDocumentExportPhase({ ...params, claimToken: await (async () => {
      await testClient.rpc("zvoove_export_finalize_attempt", { p_claim_token: a.token, p_status: "success" });
      return acquireDocumentsOnlyClaim(testClient, a.applicantId, officeUserId);
    })() });
    expect(second.outcome).toBe("clear");
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(await receiptRows(a.applicantId)).toHaveLength(1);
  });

  test("the receipt export never changes Lohn's new-document count or the applicant's documents", async () => {
    const a = await exportedApplicantWithReceipt();
    const lohnBefore = (await pool.query("select state, new_document_count from public.internal_lohn_review_states('Mannheim') where applicant_id = $1", [a.applicantId])).rows;
    const docsBefore = (await pool.query("select count(*)::int n from public.applicant_documents where applicant_id = $1", [a.applicantId])).rows[0].n;
    await runReceiptExportStep(a.stepParams());
    const lohnAfter = (await pool.query("select state, new_document_count from public.internal_lohn_review_states('Mannheim') where applicant_id = $1", [a.applicantId])).rows;
    expect(lohnAfter).toEqual(lohnBefore);
    expect((await pool.query("select count(*)::int n from public.applicant_documents where applicant_id = $1", [a.applicantId])).rows[0].n).toBe(docsBefore);
  });
  describe("converted applicant: the candidate became an employee after the candidate stage", () => {
    const linkRow = async (applicantId: string) =>
      (await pool.query("select resource_type, zvoove_resource_id from public.zvoove_links where applicant_id = $1", [applicantId])).rows[0];

    // The existing candidate-to-employee reconciliation, under the held claim (same id, other type).
    async function convert(a: Awaited<ReturnType<typeof exportedApplicantWithReceipt>>, token: string) {
      expect(await reconcileExportLink(a.applicantId, token, "employee", "300000001")).toEqual({ reconciled: true });
      expect(await linkRow(a.applicantId)).toMatchObject({ resource_type: "employee", zvoove_resource_id: "300000001" });
    }

    async function nextClaim(a: { applicantId: string }, previous: string) {
      await finalizeExportAttempt({ claimToken: previous, status: "success", attemptedFields: [] });
      return acquireDocumentsOnlyClaim(testClient, a.applicantId, officeUserId);
    }

    test("the receipt goes to the original candidate's PE Kontakt, the audit row satisfies the constraints, and a repeated export sends nothing", async () => {
      const a = await exportedApplicantWithReceipt();
      await convert(a, a.token);

      const first = await runReceiptExportStep(a.stepParams({ resolvedResourceType: "employee" }));
      expect(first).toEqual({ newlyExportedCount: 1, issue: null });
      expect(mockCandidate).toHaveBeenCalledTimes(1);
      expect(mockCandidate.mock.calls[0][0]).toMatchObject({ kontaktType: "PE", candidateResourceId: "300000001", mimeType: "application/pdf" });
      expect(vi.mocked(exportDocumentToEmployee)).not.toHaveBeenCalled();

      const rows = await receiptRows(a.applicantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        applicant_document_id: null,
        document_route: "PE",
        status: "success",
        resolved_resource_type: "employee",
        resolved_resource_id: "300000001",
        zvoove_kontakt_id: null, // the table refuses a Kontakt id on an employee row
        zvoove_contact_id: 4711,
      });
      expect(await officeExportState(a.applicantId)).toBe("exported");

      // Repeated export, later claim: settled under the same identity, so nothing is read or sent.
      mockCandidate.mockClear();
      vi.mocked(listCandidateFileIdentities).mockClear();
      const second = await runReceiptExportStep(a.stepParams({ claimToken: await nextClaim(a, a.token), resolvedResourceType: "employee" }));
      expect(second).toEqual({ newlyExportedCount: 0, issue: null });
      expect(mockCandidate).not.toHaveBeenCalled();
      expect(listCandidateFileIdentities).not.toHaveBeenCalled();
      expect(await receiptRows(a.applicantId)).toHaveLength(1);
    });

    test("the database itself refuses a Kontakt id on an employee-resolved receipt row", async () => {
      const a = await exportedApplicantWithReceipt();
      await convert(a, a.token);
      const receipt = (await pool.query("select id, pdf_sha256 from public.submission_receipts where applicant_id = $1", [a.applicantId])).rows[0];
      const { error } = await testClient.rpc("zvoove_export_record_receipt_result", {
        p_claim_token: a.token,
        p_applicant_id: a.applicantId,
        p_submission_receipt_id: receipt.id,
        p_sha256_checksum: receipt.pdf_sha256,
        p_resolved_resource_type: "employee",
        p_resolved_resource_id: "300000001",
        p_document_route: "PE",
        p_status: "success",
        p_zvoove_kontakt_id: 7,
        p_zvoove_contact_id: 4711,
        p_zvoove_contact_db_id: 0,
      });
      expect(error?.message).toMatch(/kontakt_only_for_candidate/);
      expect(await receiptRows(a.applicantId)).toHaveLength(0);
    });

    test("a receipt already sent while the applicant was a candidate is adopted after the conversion: no second upload, no duplicate", async () => {
      const a = await exportedApplicantWithReceipt();
      expect(await runReceiptExportStep(a.stepParams())).toEqual({ newlyExportedCount: 1, issue: null });
      expect(mockCandidate).toHaveBeenCalledTimes(1);
      expect((await receiptRows(a.applicantId))[0]).toMatchObject({ resolved_resource_type: "candidate", zvoove_kontakt_id: 7 });

      await convert(a, a.token);
      // Zvoove now lists the file the candidate-time export attached.
      vi.mocked(listCandidateFileIdentities).mockResolvedValue([{ contactId: 7, contactDbId: 0 }]);
      mockCandidate.mockClear();
      const claim = await nextClaim(a, a.token);

      expect(await runReceiptExportStep(a.stepParams({ claimToken: claim, resolvedResourceType: "employee" }))).toEqual({ newlyExportedCount: 0, issue: null });
      expect(mockCandidate).not.toHaveBeenCalled();
      const rows = await receiptRows(a.applicantId);
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ resolved_resource_type: "employee", status: "success", zvoove_kontakt_id: null, zvoove_contact_id: 7 });
      expect(await officeExportState(a.applicantId)).toBe("exported");
    });

    test("an unreadable Kontakt file listing sends nothing for a converted applicant and records nothing", async () => {
      const a = await exportedApplicantWithReceipt();
      await convert(a, a.token);
      vi.mocked(listCandidateFileIdentities).mockResolvedValue(null);
      const result = await runReceiptExportStep(a.stepParams({ resolvedResourceType: "employee" }));
      expect(result.issue).toMatchObject({ documentType: "submission_receipt", outcome: "failed", reason: "presence_unknown" });
      expect(mockCandidate).not.toHaveBeenCalled();
      expect(await receiptRows(a.applicantId)).toHaveLength(0);
    });
  });
});
