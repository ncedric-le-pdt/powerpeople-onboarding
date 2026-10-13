import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { mockReconcile, mockAttest } = vi.hoisted(() => ({ mockReconcile: vi.fn(), mockAttest: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-reconciliation-service", () => ({
  reconcileUncertainDocumentExport: mockReconcile,
  attestDocumentAbsent: mockAttest,
}));
vi.mock("@/lib/zvoove/outbound/export-service", () => ({ exportApplicantToZvoove: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-only-export-service", () => ({ exportDocumentsForApplicant: vi.fn() }));

import {
  mapDocumentReconciliationOutcome,
  requestZvooveDocumentAbsenceAttestation,
  requestZvooveDocumentReconciliation,
} from "@/lib/office/zvoove-export-service";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const DOCUMENT_ID = "22222222-2222-2222-2222-222222222222";
const USER_ID = "33333333-3333-3333-3333-333333333333";

beforeEach(() => {
  mockReconcile.mockReset();
  mockAttest.mockReset();
});

describe("mapDocumentReconciliationOutcome — a closed, Office-safe vocabulary", () => {
  test("adopted -> success, the row becomes exported", () => {
    expect(mapDocumentReconciliationOutcome({ status: "adopted_existing", documentId: DOCUMENT_ID })).toEqual({
      success: true,
      code: "adopted_existing",
      documentState: { documentId: DOCUMENT_ID, state: "exported" },
    });
  });

  test("released (after an Office attestation) -> success, the row becomes failed (retryable through the normal action)", () => {
    expect(mapDocumentReconciliationOutcome({ status: "released", documentId: DOCUMENT_ID })).toEqual({
      success: true,
      code: "released",
      documentState: { documentId: DOCUMENT_ID, state: "failed" },
    });
  });

  test.each([
    [{ status: "no_match_found" as const }, "no_match_found"],
    [{ status: "not_releasable" as const }, "not_releasable"],
    [{ status: "too_recent" as const }, "too_recent"],
    [{ status: "unclear" as const, reason: "verification_incomplete" as const }, "unclear"],
    [{ status: "unclear" as const, reason: "recording_failed" as const }, "unclear"],
    [{ status: "not_reconcilable" as const }, "not_reconcilable"],
    [{ status: "concurrent_export" as const }, "concurrent_export"],
    [{ status: "claim_denied" as const, errorCode: "applicant_not_exportable" as const }, "not_exported"],
    [{ status: "claim_denied" as const, errorCode: "export_not_available" as const }, "export_unavailable"],
    [{ status: "failed" as const, errorCode: "document_reconciliation_incomplete" as const }, "unclear"],
    [{ status: "failed" as const, errorCode: "unexpected_error" as const }, "unexpected_error"],
  ])("%j -> %s, with no document state change", (outcome, code) => {
    const result = mapDocumentReconciliationOutcome(outcome);
    expect(result).toEqual({ success: false, code });
    expect(result).not.toHaveProperty("documentState");
  });

  test("nothing internal crosses the boundary (no raw error code, resource id, claim token)", () => {
    const serialized = JSON.stringify(mapDocumentReconciliationOutcome({ status: "claim_denied", errorCode: "export_not_available" }));
    expect(serialized).not.toContain("export_not_available");
  });
});

describe("requestZvooveDocumentReconciliation — input validation before any claim", () => {
  test.each([
    ["a malformed applicant id", "nope", DOCUMENT_ID, "Grund der Prüfung"],
    ["a malformed document id", APPLICANT_ID, "nope", "Grund der Prüfung"],
    ["a too short note", APPLICANT_ID, DOCUMENT_ID, "abc"],
    ["a blank note", APPLICANT_ID, DOCUMENT_ID, "      "],
    ["a too long note", APPLICANT_ID, DOCUMENT_ID, "x".repeat(801)],
  ])("%s -> invalid_request, nothing is reconciled", async (_label, applicantId, documentId, note) => {
    expect(await requestZvooveDocumentReconciliation(applicantId, documentId, note, USER_ID, "Mannheim")).toEqual({
      success: false,
      code: "invalid_request",
    });
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  test("passes the session user, the session branch and the trimmed note to the recovery", async () => {
    mockReconcile.mockResolvedValue({ status: "released", documentId: DOCUMENT_ID });

    const result = await requestZvooveDocumentReconciliation(APPLICANT_ID, DOCUMENT_ID, "  Datei fehlt in zvoove  ", USER_ID, "Hannover");

    expect(mockReconcile).toHaveBeenCalledWith({
      applicantId: APPLICANT_ID,
      documentId: DOCUMENT_ID,
      officeBranch: "Hannover",
      officeUserId: USER_ID,
      note: "Datei fehlt in zvoove",
    });
    expect(result.code).toBe("released");
  });
});

describe("requestZvooveDocumentAbsenceAttestation — explicit confirmation, reason, session identity", () => {
  test.each([
    ["no explicit confirmation", APPLICANT_ID, DOCUMENT_ID, "Datei fehlt laut Kollegin", false],
    ["a malformed applicant id", "nope", DOCUMENT_ID, "Datei fehlt laut Kollegin", true],
    ["a malformed document id", APPLICANT_ID, "nope", "Datei fehlt laut Kollegin", true],
    ["a too short reason", APPLICANT_ID, DOCUMENT_ID, "abc", true],
    ["a blank reason", APPLICANT_ID, DOCUMENT_ID, "     ", true],
    ["a too long reason", APPLICANT_ID, DOCUMENT_ID, "x".repeat(801), true],
  ])("%s -> invalid_request, nothing is attested", async (_label, applicantId, documentId, note, confirmed) => {
    expect(await requestZvooveDocumentAbsenceAttestation(applicantId, documentId, note, confirmed, USER_ID, "Mannheim")).toEqual({
      success: false,
      code: "invalid_request",
    });
    expect(mockAttest).not.toHaveBeenCalled();
  });

  test("passes the session user, the session branch and the trimmed reason to the attestation — and never uses the search path", async () => {
    mockAttest.mockResolvedValue({ status: "released", documentId: DOCUMENT_ID });

    const result = await requestZvooveDocumentAbsenceAttestation(APPLICANT_ID, DOCUMENT_ID, "  Kollegin mit zvoove-Zugriff bestätigt  ", true, USER_ID, "Hannover");

    expect(mockAttest).toHaveBeenCalledWith({
      applicantId: APPLICANT_ID,
      documentId: DOCUMENT_ID,
      officeBranch: "Hannover",
      officeUserId: USER_ID,
      note: "Kollegin mit zvoove-Zugriff bestätigt",
    });
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, code: "released", documentState: { documentId: DOCUMENT_ID, state: "failed" } });
  });
});
