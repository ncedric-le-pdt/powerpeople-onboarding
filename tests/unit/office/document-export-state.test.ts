import { describe, expect, test } from "vitest";
import { describeExportStatusOverride, isDocumentTransferable } from "@/lib/office/document-export-state";

describe("isDocumentTransferable", () => {
  const base = { documentType: "infection_protection_instruction", reviewStatus: "verified", exportState: "not_exported", resourceType: "candidate" } as const;

  test("a verified, unexported document with a route is transferable", () => {
    expect(isDocumentTransferable(base)).toBe(true);
  });

  test("a clean previous failure is retryable", () => {
    expect(isDocumentTransferable({ ...base, exportState: "failed" })).toBe(true);
  });

  test.each(["exported", "reconciliation_required"] as const)("%s is never offered", (exportState) => {
    expect(isDocumentTransferable({ ...base, exportState })).toBe(false);
  });

  test.each(["uploaded", "rejected", "pending_upload", null] as const)("review status %s is never transferable", (reviewStatus) => {
    expect(isDocumentTransferable({ ...base, reviewStatus })).toBe(false);
  });

  test("a retired document type is never transferable", () => {
    expect(isDocumentTransferable({ ...base, documentType: "identity_document" })).toBe(false);
  });

  test("an unknown target type offers nothing", () => {
    expect(isDocumentTransferable({ ...base, resourceType: null })).toBe(false);
  });

  test("a candidate document type without a Kontakt route is not transferable, an employee one is", () => {
    expect(isDocumentTransferable({ ...base, documentType: "payslip_unmapped", resourceType: "candidate" })).toBe(false);
    expect(isDocumentTransferable({ ...base, documentType: "school_certificate", resourceType: "employee" })).toBe(true);
  });
});

describe("describeExportStatusOverride — one visible status: Geprüft -> Exportiert", () => {
  test.each([
    ["exported", "Exportiert", "success"],
    ["failed", "Übertragung fehlgeschlagen", "error"],
    ["reconciliation_required", "Zvoove-Übertragung unklar – Abgleich erforderlich", "warning"],
  ] as const)("a verified document with export state %s reads %s", (exportState, label, tone) => {
    expect(describeExportStatusOverride({ reviewStatus: "verified", exportState })).toEqual({ label, tone });
  });

  test("verified with no export evidence keeps the review label (Geprüft)", () => {
    expect(describeExportStatusOverride({ reviewStatus: "verified", exportState: "not_exported" })).toBeNull();
    expect(describeExportStatusOverride({ reviewStatus: "verified", exportState: null })).toBeNull();
  });

  test.each(["uploaded", "rejected", "pending_upload", null] as const)("a %s document always keeps its review label", (reviewStatus) => {
    for (const exportState of ["exported", "failed", "reconciliation_required", "not_exported"] as const) {
      expect(describeExportStatusOverride({ reviewStatus, exportState })).toBeNull();
    }
  });
});

describe("isDocumentTransferable — permit files", () => {
  test("a verified permit file is offered without waiting for any other file", () => {
    expect(isDocumentTransferable({ documentType: "residence_permit", reviewStatus: "verified", exportState: "not_exported", resourceType: "candidate" })).toBe(true);
    expect(isDocumentTransferable({ documentType: "work_permit", reviewStatus: "verified", exportState: "failed", resourceType: "employee" })).toBe(true);
  });

  test("an unverified permit file is not offered", () => {
    expect(isDocumentTransferable({ documentType: "residence_permit", reviewStatus: "uploaded", exportState: "not_exported", resourceType: "candidate" })).toBe(false);
  });
});
