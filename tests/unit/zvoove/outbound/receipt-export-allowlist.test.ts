import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { runReceiptExportStep } from "@/lib/zvoove/outbound/receipt-export";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import { verifyRemoteDocumentPresence } from "@/lib/zvoove/outbound/document-presence";
import {
  findSettledReceiptExport,
  getFinalizedReceiptForExport,
  hasPriorReceiptUploadAttempt,
  recordReceiptExportResult,
} from "@/lib/zvoove/outbound/receipt-export-rpc";

vi.mock("@/lib/receipt/receipt-service", () => ({ loadVerifiedReceiptBytes: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({ exportDocumentToCandidate: vi.fn(), listCandidateFileIdentities: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({ exportDocumentToEmployee: vi.fn(), listEmployeeDocuments: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/document-presence")>()),
  verifyRemoteDocumentPresence: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/receipt-export-rpc", () => ({
  findSettledReceiptExport: vi.fn(),
  getFinalizedReceiptForExport: vi.fn(),
  hasPriorReceiptUploadAttempt: vi.fn(),
  recordReceiptExportResult: vi.fn(),
}));

const mockGetReceipt = vi.mocked(getFinalizedReceiptForExport);
const mockBytes = vi.mocked(loadVerifiedReceiptBytes);
const mockSettled = vi.mocked(findSettledReceiptExport);
const mockHasPrior = vi.mocked(hasPriorReceiptUploadAttempt);
const mockRecord = vi.mocked(recordReceiptExportResult);
const mockCandidate = vi.mocked(exportDocumentToCandidate);
const mockEmployee = vi.mocked(exportDocumentToEmployee);
const mockPresence = vi.mocked(verifyRemoteDocumentPresence);

const SHA = "a".repeat(64);
const REF = { receiptId: "receipt-1", applicantId: "applicant-1", storagePath: "p.pdf", pdfSha256: SHA, byteSize: 5, submittedAt: "2026-10-14T08:30:15.123456Z" };
const EMPLOYEE = {
  claimToken: "claim-1",
  applicantId: "applicant-1",
  officeBranch: "Mannheim",
  resolvedResourceType: "employee" as const,
  resolvedResourceId: "400000009",
  claimDeadlineMs: Date.now() + 270_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
  mockGetReceipt.mockResolvedValue({ ref: REF, exportState: "not_exported" });
  mockBytes.mockResolvedValue({ ok: true, bytes: Buffer.from("%PDF-") });
  mockSettled.mockResolvedValue(null);
  mockHasPrior.mockResolvedValue(false);
  mockRecord.mockResolvedValue({ recorded: true, id: "row-1" });
  mockEmployee.mockResolvedValue({ outcome: "success", zvooveContactId: 12, zvooveContactDbId: 0 });
});

const NOTHING = { newlyExportedCount: 0, issue: null };

describe("receipt step with the real test-mode gate", () => {
  test("allowlisted employee id: exactly one write", async () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", "true");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", "400000001, 400000009");
    expect(await runReceiptExportStep(EMPLOYEE)).toEqual({ newlyExportedCount: 1, issue: null });
    expect(mockEmployee).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["an employee id that is not listed", "true", "400000001", "400000009"],
    ["a missing list", "true", undefined, "400000009"],
    ["an empty list", "true", "", "400000009"],
    ["a malformed list (one bad entry blocks all)", "true", "400000009,abc", "400000009"],
    ["a trailing comma", "true", "400000009,", "400000009"],
    ["a Personalnummer-shaped value that is not the resolved resource id", "true", "10001234", "400000009"],
    ["a typo in the mode value", "TRUE", undefined, "400000009"],
    ["the list set without the mode", undefined, "400000001", "400000009"],
  ])("%s: nothing is read, written or recorded", async (_n, mode, list, id) => {
    if (mode !== undefined) vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", mode);
    if (list !== undefined) vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", list);
    expect(await runReceiptExportStep({ ...EMPLOYEE, resolvedResourceId: id })).toEqual(NOTHING);
    expect(mockGetReceipt).not.toHaveBeenCalled();
    expect(mockEmployee).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("an allowlisted id never lets a candidate through, even one with the same number", async () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", "true");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", "400000009");
    expect(await runReceiptExportStep({ ...EMPLOYEE, resolvedResourceType: "candidate" })).toEqual(NOTHING);
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("the allowlist cannot open anything while the global switch is off", async () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", "true");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", "400000009");
    expect(await runReceiptExportStep(EMPLOYEE)).toEqual(NOTHING);
    expect(mockEmployee).not.toHaveBeenCalled();
  });

  test("idempotency still applies to an allowlisted employee: a settled success is never re-sent", async () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", "true");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", "400000009");
    mockSettled.mockResolvedValue({ status: "success", zvooveContactId: 12, zvooveContactDbId: 0 });
    expect(await runReceiptExportStep(EMPLOYEE)).toEqual(NOTHING);
    expect(mockEmployee).not.toHaveBeenCalled();
  });

  test("retry after a possibly-landed upload for an allowlisted employee still reads Zvoove first and sends nothing if unreadable", async () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", "true");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", "400000009");
    mockHasPrior.mockResolvedValue(true);
    mockPresence.mockResolvedValue({ outcome: "unknown", reason: "listing_failed" } as never);
    expect(await runReceiptExportStep(EMPLOYEE)).toMatchObject({ newlyExportedCount: 0, issue: { outcome: "failed" } });
    expect(mockEmployee).not.toHaveBeenCalled();
  });

  test("outside test mode the committed behavior is unchanged: any employee passes", async () => {
    expect(await runReceiptExportStep({ ...EMPLOYEE, resolvedResourceId: "400000777" })).toEqual({ newlyExportedCount: 1, issue: null });
  });
});
