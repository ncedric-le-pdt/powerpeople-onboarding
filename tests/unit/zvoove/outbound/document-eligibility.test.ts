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
    expect(evaluateDocumentEligibility([doc({})])).toMatchObject({
      toExport: [{ documentType: "infection_protection_instruction", documentId: "doc-1" }],
    });
  });

  test.each([
    ["missing (no document row)", { documentId: null, status: null }],
    ["pending_upload", { status: "pending_upload" }],
    ["uploaded, not yet reviewed", { status: "uploaded" }],
    ["rejected", { status: "rejected" }],
  ] as const)("a required document that is %s is skipped — it never blocks", (_label, overrides) => {
    expect(evaluateDocumentEligibility([doc(overrides)])).toMatchObject({ toExport: [] });
  });

  test.each([
    ["missing", { documentId: null, status: null }],
    ["uploaded", { status: "uploaded" }],
    ["rejected", { status: "rejected" }],
  ] as const)("an optional document that is %s is skipped", (_label, overrides) => {
    expect(evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit", ...overrides })])).toMatchObject({ toExport: [] });
  });

  test("an optional verified document is exported", () => {
    expect(evaluateDocumentEligibility([doc({ isRequired: false, documentType: "residence_permit" })])).toMatchObject({
      toExport: [{ documentType: "residence_permit", documentId: "doc-1" }],
    });
  });

  test("scenario B: verified A + rejected B + missing C -> only A is exported", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "infection_protection_instruction", documentId: "doc-a", status: "verified" }),
      doc({ documentType: "residence_permit", documentId: "doc-b", status: "rejected" }),
      doc({ documentType: "university_enrollment_certificate", documentId: null, status: null }),
    ]);
    expect(result).toMatchObject({ toExport: [{ documentType: "infection_protection_instruction", documentId: "doc-a" }] });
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
    expect(evaluateDocumentEligibility([])).toMatchObject({ toExport: [] });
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
      expect(result).toMatchObject({ toExport: [] });
    },
  );

  test("the other retired (Ticket 5.11.8) types are dropped the same way", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "apprenticeship_document", documentId: null, status: null }),
      doc({ documentType: "driver_license", isRequired: false }),
    ]);
    expect(result).toMatchObject({ toExport: [] });
  });

  test("a retired row next to active documents leaves only the active ones", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentType: "identity_document", documentId: "doc-id" }),
      doc({ documentType: "infection_protection_instruction", documentId: "doc-gb" }),
      doc({ documentType: "university_enrollment_certificate", isRequired: false, documentId: "doc-is" }),
    ]);
    expect(result).toMatchObject({
      toExport: [
        { documentType: "infection_protection_instruction", documentId: "doc-gb" },
        { documentType: "university_enrollment_certificate", documentId: "doc-is" },
      ],
    });
  });
});

describe("evaluateDocumentEligibility — permit documents (max two files, no side labels)", () => {
  const permit = (overrides: Partial<ExportableDocument>) =>
    doc({ requirementId: "req-ae", documentType: "residence_permit", isRequired: false, ...overrides });

  test("one verified file is exported alone, whatever its label", () => {
    for (const side of [null, "front", "back"] as const) {
      expect(evaluateDocumentEligibility([permit({ documentId: "one", side })])).toEqual({
        toExport: [{ documentType: "residence_permit", documentId: "one" }],
        pairs: [],
      });
    }
  });

  test.each([
    ["uploaded, not reviewed", { status: "uploaded" as const }],
    ["rejected", { status: "rejected" as const }],
    ["pending_upload", { status: "pending_upload" as const }],
  ])("an unverified second file (%s) never blocks the verified first file", (_name, overrides) => {
    const result = evaluateDocumentEligibility([permit({ documentId: "first" }), permit({ documentId: "second", ...overrides })]);
    expect(result.toExport).toEqual([{ documentType: "residence_permit", documentId: "first" }]);
    expect(result.pairs).toEqual([]);
  });

  test("no verified file exports nothing", () => {
    const result = evaluateDocumentEligibility([
      permit({ documentId: "a", status: "uploaded" }),
      permit({ documentId: "b", status: "rejected" }),
    ]);
    expect(result).toEqual({ toExport: [], pairs: [] });
  });

  test("two verified files form one pair; labelled sides order Vorseite first", () => {
    const result = evaluateDocumentEligibility([
      permit({ documentId: "back", side: "back" }),
      permit({ documentId: "front", side: "front" }),
    ]);
    expect(result.toExport).toEqual([]);
    expect(result.pairs).toEqual([
      {
        documentType: "residence_permit",
        requirementId: "req-ae",
        files: [
          { documentType: "residence_permit", documentId: "front" },
          { documentType: "residence_permit", documentId: "back" },
        ],
      },
    ]);
  });

  test("unlabelled files are ordered by upload time, then id — the same set always gives the same order", () => {
    const early = permit({ documentId: "z-early", uploadedAt: "2026-10-01T10:00:00Z" });
    const late = permit({ documentId: "a-late", uploadedAt: "2026-10-02T10:00:00Z" });
    for (const input of [[early, late], [late, early]]) {
      expect(evaluateDocumentEligibility(input).pairs[0].files.map((f) => f.documentId)).toEqual(["z-early", "a-late"]);
    }
    const tieA = permit({ documentId: "a" });
    const tieB = permit({ documentId: "b" });
    for (const input of [[tieA, tieB], [tieB, tieA]]) {
      expect(evaluateDocumentEligibility(input).pairs[0].files.map((f) => f.documentId)).toEqual(["a", "b"]);
    }
  });

  test("a labelled file sorts before an unlabelled one (legacy front + new unlabelled file)", () => {
    const result = evaluateDocumentEligibility([permit({ documentId: "new", uploadedAt: "2026-01-01T00:00:00Z" }), permit({ documentId: "old-front", side: "front" })]);
    expect(result.pairs[0].files.map((f) => f.documentId)).toEqual(["old-front", "new"]);
  });

  test("a rejected file next to two verified ones does not count; the Arbeitserlaubnis is independent", () => {
    const work = (overrides: Partial<ExportableDocument>) =>
      doc({ requirementId: "req-work", documentType: "work_permit", isRequired: false, ...overrides });
    const result = evaluateDocumentEligibility([
      permit({ documentId: "a" }),
      permit({ documentId: "b" }),
      work({ documentId: "w1" }),
      work({ documentId: "w2", status: "rejected" }),
    ]);
    expect(result.pairs.map((p) => p.documentType)).toEqual(["residence_permit"]);
    expect(result.toExport).toEqual([{ documentType: "work_permit", documentId: "w1" }]);
  });

  test("more than two verified files (not allowed by the database) each go out alone, never combined", () => {
    const result = evaluateDocumentEligibility([permit({ documentId: "a" }), permit({ documentId: "b" }), permit({ documentId: "c" })]);
    expect(result.pairs).toEqual([]);
    expect(result.toExport.map((d) => d.documentId)).toEqual(["a", "b", "c"]);
  });

  test("a side label on a type that is not a permit is ignored; other types keep exporting file by file", () => {
    const result = evaluateDocumentEligibility([
      doc({ documentId: "gb", side: "front" }),
      doc({ requirementId: "req-s", documentType: "school_certificate", documentId: "s1" }),
      doc({ requirementId: "req-s", documentType: "school_certificate", documentId: "s2" }),
    ]);
    expect(result.toExport.map((d) => d.documentId)).toEqual(["gb", "s1", "s2"]);
    expect(result.pairs).toEqual([]);
  });
});
