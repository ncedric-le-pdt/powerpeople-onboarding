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

describe("evaluateDocumentEligibility — front/back permit documents", () => {
  const side = (overrides: Partial<ExportableDocument>) =>
    doc({ requirementId: "req-ae", documentType: "residence_permit", isRequired: false, ...overrides });
  const FRONT = side({ documentId: "front", side: "front" });
  const BACK = side({ documentId: "back", side: "back" });

  test("front and back both verified -> one pair (front first), neither exported alone", () => {
    expect(evaluateDocumentEligibility([BACK, FRONT])).toEqual({
      toExport: [],
      pairs: [
        {
          documentType: "residence_permit",
          requirementId: "req-ae",
          front: { documentType: "residence_permit", documentId: "front" },
          back: { documentType: "residence_permit", documentId: "back" },
        },
      ],
      held: [],
    });
  });

  test("the Arbeitserlaubnis pairs the same way, independent of the Aufenthaltstitel", () => {
    const work = (overrides: Partial<ExportableDocument>) =>
      doc({ requirementId: "req-work", documentType: "work_permit", isRequired: false, ...overrides });
    const result = evaluateDocumentEligibility([
      FRONT,
      BACK,
      work({ documentId: "w-front", side: "front" }),
      work({ documentId: "w-back", side: "back", status: "uploaded" }),
    ]);

    expect(result.pairs.map((pair) => pair.documentType)).toEqual(["residence_permit"]);
    expect(result.held).toEqual([
      { documentType: "work_permit", requirementId: "req-work", front: null, back: "unverified", waitingDocumentIds: ["w-front"] },
    ]);
  });

  test.each([
    ["back missing", [FRONT], { front: null, back: "missing" }],
    ["front missing", [BACK], { front: "missing", back: null }],
    ["back uploaded, not reviewed", [FRONT, { ...BACK, status: "uploaded" as const }], { front: null, back: "unverified" }],
    ["back rejected", [FRONT, { ...BACK, status: "rejected" as const }], { front: null, back: "unverified" }],
    ["front pending", [{ ...FRONT, status: "pending_upload" as const }, BACK], { front: "unverified", back: null }],
  ])("%s -> held, the verified side is not exported alone", (_name, documents, expected) => {
    const result = evaluateDocumentEligibility(documents);

    expect(result.toExport).toEqual([]);
    expect(result.pairs).toEqual([]);
    expect(result.held).toMatchObject([expected]);
  });

  test("two verified files for one side are ambiguous: nothing is combined", () => {
    const result = evaluateDocumentEligibility([FRONT, BACK, { ...BACK, documentId: "back-2" }]);

    expect(result.pairs).toEqual([]);
    expect(result.held).toMatchObject([{ back: "ambiguous" }]);
  });

  test("a rejected old file next to a verified replacement of the same side still pairs", () => {
    const result = evaluateDocumentEligibility([FRONT, { ...BACK, documentId: "old-back", status: "rejected" }, BACK]);

    expect(result.pairs).toHaveLength(1);
    expect(result.pairs[0].back.documentId).toBe("back");
  });

  test("a verified permit file WITHOUT a side is not part of a pair: it keeps exporting on its own", () => {
    const result = evaluateDocumentEligibility([side({ documentId: "old", side: null }), side({ documentId: "also-old" })]);

    expect(result.toExport.map((d) => d.documentId)).toEqual(["old", "also-old"]);
    expect(result.pairs).toEqual([]);
    expect(result.held).toEqual([]);
  });

  test("a side label on a type that has no sides is ignored", () => {
    const result = evaluateDocumentEligibility([doc({ documentId: "gb", side: "front" })]);

    expect(result.toExport.map((d) => d.documentId)).toEqual(["gb"]);
  });

  test("single documents next to a pair are unaffected", () => {
    const result = evaluateDocumentEligibility([FRONT, BACK, doc({ documentId: "gb" })]);

    expect(result.toExport.map((d) => d.documentId)).toEqual(["gb"]);
    expect(result.pairs).toHaveLength(1);
  });
});
