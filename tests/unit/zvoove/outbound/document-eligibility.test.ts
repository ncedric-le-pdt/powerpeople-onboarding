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

describe("evaluateDocumentEligibility — every document is judged on its own", () => {
  test("a current verified document is exported", () => {
    expect(evaluateDocumentEligibility([doc({})])).toEqual({
      toExport: [{ documentType: "infection_protection_instruction", documentId: "doc-1" }],
    });
  });

  test.each([
    ["missing (no document row)", { documentId: null, status: null }],
    ["pending_upload", { status: "pending_upload" }],
    ["uploaded, not yet reviewed", { status: "uploaded" }],
    ["rejected", { status: "rejected" }],
  ] as const)("a required document that is %s is skipped — it never blocks", (_label, overrides) => {
    expect(evaluateDocumentEligibility([doc(overrides)])).toEqual({ toExport: [] });
  });

  test.each([
    ["missing", { documentId: null, status: null }],
    ["uploaded", { status: "uploaded" }],
    ["rejected", { status: "rejected" }],
  ] as const)("an optional document that is %s is skipped", (_label, overrides) => {
    expect(evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit", ...overrides })])).toEqual({ toExport: [] });
  });

  test("an optional verified document is exported", () => {
    expect(evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit" })])).toEqual({
      toExport: [{ documentType: "residence_permit", documentId: "doc-1" }],
    });
  });

  test("scenario B: verified A + rejected B + missing C -> only A is exported", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "infection_protection_instruction", documentId: "doc-a", status: "verified" }),
      doc({ documentType: "residence_permit", documentId: "doc-b", status: "rejected" }),
      doc({ documentType: "university_enrollment_certificate", documentId: null, status: null }),
    ]);
    expect(result).toEqual({ toExport: [{ documentType: "infection_protection_instruction", documentId: "doc-a" }] });
  });

  test("scenario A: one of three requested documents available -> that one is exported, the missing ones do not matter", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "infection_protection_instruction", documentId: "doc-a" }),
      doc({ documentType: "residence_permit", documentId: null, status: null }),
      doc({ documentType: "school_certificate", documentId: null, status: null }),
    ]);
    expect(result.toExport).toHaveLength(1);
  });

  test("no requirements at all -> nothing to export", () => {
    expect(evaluateDocumentEligibility([])).toEqual({ toExport: [] });
  });

  test("superseded rows never reach this function (office_get_applicant_documents' own contract); a verified row is always the current one", () => {
    expect(evaluateDocumentEligibility([doc({})]).toExport).toHaveLength(1);
  });
});

describe("evaluateDocumentEligibility — Ticket P1 retired document types", () => {
  test.each(["verified", "uploaded", "pending_upload", "rejected", null] as const)(
    "a historical required identity_document (%s) is never exported",
    (status) => {
      const result = evaluateDocumentEligibility([
        doc({ documentType: "identity_document", status, documentId: status === null ? null : "doc-id" }),
      ]);
      expect(result).toEqual({ toExport: [] });
    },
  );

  test("the other retired (Ticket 5.11.8) types are dropped the same way", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "apprenticeship_document", documentId: null, status: null }),
      doc({ documentType: "driver_license", isRequired: false }),
    ]);
    expect(result).toEqual({ toExport: [] });
  });

  test("a retired row next to active documents leaves only the active ones", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "identity_document", documentId: "doc-id" }),
      doc({ documentType: "infection_protection_instruction", documentId: "doc-gb" }),
      doc({ documentType: "university_enrollment_certificate", isRequired: false, documentId: "doc-is" }),
    ]);
    expect(result).toEqual({
      toExport: [
        { documentType: "infection_protection_instruction", documentId: "doc-gb" },
        { documentType: "university_enrollment_certificate", documentId: "doc-is" },
      ],
    });
  });
});
