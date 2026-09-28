import { describe, expect, test } from "vitest";
import { evaluateDocumentEligibility } from "@/lib/zvoove/outbound/document-eligibility";
import type { ExportableDocument } from "@/lib/zvoove/outbound/document-export-rpc";

function doc(overrides: Partial<ExportableDocument>): ExportableDocument {
  return {
    requirementId: "req-1",
    documentType: "infection_protection_instruction",
    isRequired: true,
    documentId: "doc-1",
    status: "verified",
    ...overrides,
  };
}

describe("evaluateDocumentEligibility — Ticket T11 final eligibility rules", () => {
  test("required + current verified -> exported", () => {
    const result = evaluateDocumentEligibility([doc({})]);
    expect(result).toEqual({ eligible: true, toExport: [{ documentType: "infection_protection_instruction", documentId: "doc-1" }] });
  });

  test("required + missing (no document row at all) -> blocks", () => {
    const result = evaluateDocumentEligibility([doc({ documentId: null, status: null })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["infection_protection_instruction"] });
  });

  test("required + uploaded/unverified -> blocks", () => {
    const result = evaluateDocumentEligibility([doc({ status: "uploaded" })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["infection_protection_instruction"] });
  });

  test("required + pending_upload -> blocks (counts as uploaded/unverified for gate purposes)", () => {
    const result = evaluateDocumentEligibility([doc({ status: "pending_upload" })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["infection_protection_instruction"] });
  });

  test("required + rejected -> blocks", () => {
    const result = evaluateDocumentEligibility([doc({ status: "rejected" })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["infection_protection_instruction"] });
  });

  test("optional + current verified -> exported", () => {
    const result = evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit" })]);
    expect(result).toEqual({ eligible: true, toExport: [{ documentType: "residence_permit", documentId: "doc-1" }] });
  });

  test("optional + absent -> ignored, never blocks", () => {
    const result = evaluateDocumentEligibility([
      doc({ isRequired: false, documentType: "residence_permit", documentId: null, status: null }),
    ]);
    expect(result).toEqual({ eligible: true, toExport: [] });
  });

  test("optional + uploaded/unverified -> ignored, never blocks", () => {
    const result = evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit", status: "uploaded" })]);
    expect(result).toEqual({ eligible: true, toExport: [] });
  });

  test("optional + rejected -> ignored, never blocks", () => {
    const result = evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit", status: "rejected" })]);
    expect(result).toEqual({ eligible: true, toExport: [] });
  });

  test("a superseded document never appears in the input at all (office_get_applicant_documents' own contract) — nothing to special-case here", () => {
    // evaluateDocumentEligibility trusts its input is already filtered to
    // non-superseded rows; this test documents that trust rather than
    // re-implementing the filter.
    const result = evaluateDocumentEligibility([doc({})]);
    expect(result.eligible).toBe(true);
  });

  test("one blocked required document blocks the whole applicant even when every optional document is fine", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "infection_protection_instruction", status: "rejected" }),
      doc({ isRequired: false, documentType: "residence_permit", documentId: "doc-2" }),
    ]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["infection_protection_instruction"] });
  });

  test("multiple blocked required documents are all reported", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "infection_protection_instruction", status: "rejected" }),
      doc({ documentType: "future_required_document", documentId: null, status: null }),
    ]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["infection_protection_instruction", "future_required_document"] });
  });

  test("no requirements at all -> eligible with nothing to export", () => {
    expect(evaluateDocumentEligibility([])).toEqual({ eligible: true, toExport: [] });
  });
});

describe("evaluateDocumentEligibility — Ticket P1 retired document types", () => {
  test.each(["verified", "uploaded", "pending_upload", "rejected", null] as const)(
    "a historical required identity_document (%s) never blocks and is never exported",
    (status) => {
      const result = evaluateDocumentEligibility([
        doc({ documentType: "identity_document", status, documentId: status === null ? null : "doc-id" }),
      ]);
      expect(result).toEqual({ eligible: true, toExport: [] });
    },
  );

  test("the other retired (Ticket 5.11.8) types are dropped the same way", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "apprenticeship_document", documentId: null, status: null }),
      doc({ documentType: "driver_license", isRequired: false }),
    ]);
    expect(result).toEqual({ eligible: true, toExport: [] });
  });

  test("a retired row next to active documents leaves only the active ones", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "identity_document", documentId: "doc-id" }),
      doc({ documentType: "infection_protection_instruction", documentId: "doc-gb" }),
      doc({ documentType: "university_enrollment_certificate", isRequired: false, documentId: "doc-is" }),
    ]);
    expect(result).toEqual({
      eligible: true,
      toExport: [
        { documentType: "infection_protection_instruction", documentId: "doc-gb" },
        { documentType: "university_enrollment_certificate", documentId: "doc-is" },
      ],
    });
  });
});
