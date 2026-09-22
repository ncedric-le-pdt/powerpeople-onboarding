import { describe, expect, test } from "vitest";
import { evaluateDocumentEligibility } from "@/lib/zvoove/outbound/document-eligibility";
import type { ExportableDocument } from "@/lib/zvoove/outbound/document-export-rpc";

function doc(overrides: Partial<ExportableDocument>): ExportableDocument {
  return {
    requirementId: "req-1",
    documentType: "identity_document",
    isRequired: true,
    documentId: "doc-1",
    status: "verified",
    ...overrides,
  };
}

describe("evaluateDocumentEligibility — Ticket T11 final eligibility rules", () => {
  test("required + current verified -> exported", () => {
    const result = evaluateDocumentEligibility([doc({})]);
    expect(result).toEqual({ eligible: true, toExport: [{ documentType: "identity_document", documentId: "doc-1" }] });
  });

  test("required + missing (no document row at all) -> blocks", () => {
    const result = evaluateDocumentEligibility([doc({ documentId: null, status: null })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["identity_document"] });
  });

  test("required + uploaded/unverified -> blocks", () => {
    const result = evaluateDocumentEligibility([doc({ status: "uploaded" })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["identity_document"] });
  });

  test("required + pending_upload -> blocks (counts as uploaded/unverified for gate purposes)", () => {
    const result = evaluateDocumentEligibility([doc({ status: "pending_upload" })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["identity_document"] });
  });

  test("required + rejected -> blocks", () => {
    const result = evaluateDocumentEligibility([doc({ status: "rejected" })]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["identity_document"] });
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
      doc({ documentType: "identity_document", status: "rejected" }),
      doc({ isRequired: false, documentType: "residence_permit", documentId: "doc-2" }),
    ]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["identity_document"] });
  });

  test("multiple blocked required documents are all reported", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "identity_document", status: "rejected" }),
      doc({ documentType: "infection_protection_instruction", documentId: null, status: null }),
    ]);
    expect(result).toEqual({ eligible: false, blockedDocumentTypes: ["identity_document", "infection_protection_instruction"] });
  });

  test("no requirements at all -> eligible with nothing to export", () => {
    expect(evaluateDocumentEligibility([])).toEqual({ eligible: true, toExport: [] });
  });
});
