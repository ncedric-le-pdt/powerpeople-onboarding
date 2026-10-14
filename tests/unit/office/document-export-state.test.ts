import { describe, expect, test } from "vitest";
import { describeExportStatusOverride, describePairHolds, isDocumentTransferable } from "@/lib/office/document-export-state";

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

describe("isDocumentTransferable — front/back pairs", () => {
  test("a verified side that waits for its other side is not offered", () => {
    expect(
      isDocumentTransferable({ documentType: "residence_permit", reviewStatus: "verified", exportState: "not_exported", resourceType: "candidate", heldForPair: true }),
    ).toBe(false);
  });

  test("a complete pair is offered", () => {
    expect(
      isDocumentTransferable({ documentType: "residence_permit", reviewStatus: "verified", exportState: "not_exported", resourceType: "candidate", heldForPair: false }),
    ).toBe(true);
  });
});

describe("describePairHolds — why a Vorseite/Rückseite is not sent yet", () => {
  const doc = (over: Partial<Parameters<typeof describePairHolds>[0][number]>) => ({
    requirementId: "req-ae",
    documentType: "residence_permit",
    documentId: "x",
    status: "verified" as const,
    side: null,
    ...over,
  });

  test("both sides verified: nothing is held", () => {
    expect(describePairHolds([doc({ documentId: "f", side: "front" }), doc({ documentId: "b", side: "back" })])).toEqual([]);
  });

  test("Rückseite missing: the verified Vorseite is held, with a clear reason", () => {
    expect(describePairHolds([doc({ documentId: "f", side: "front" })])).toEqual([
      { kind: "incomplete", documentTypeLabel: "Aufenthaltstitel", reasons: ["Rückseite fehlt"], heldDocumentIds: ["f"] },
    ]);
  });

  test("Vorseite not reviewed yet", () => {
    expect(describePairHolds([doc({ documentId: "f", side: "front", status: "uploaded" }), doc({ documentId: "b", side: "back" })])).toEqual([
      { kind: "incomplete", documentTypeLabel: "Aufenthaltstitel", reasons: ["Vorseite ist noch nicht geprüft"], heldDocumentIds: ["b"] },
    ]);
  });

  test("the Arbeitserlaubnis is described with its own name", () => {
    expect(
      describePairHolds([doc({ requirementId: "req-w", documentType: "work_permit", documentId: "wf", side: "front" })])[0].documentTypeLabel,
    ).toBe("Arbeitserlaubnis");
  });

  test("nothing verified yet is ordinary review, not a hold", () => {
    expect(describePairHolds([doc({ documentId: "f", side: "front", status: "uploaded" })])).toEqual([]);
  });

  test("an older file without a side and any other document type are never held", () => {
    expect(describePairHolds([doc({ documentId: "old" }), doc({ documentType: "school_certificate", requirementId: "s", documentId: "s1", side: "front" })])).toEqual([]);
  });
});

describe("describePairHolds — a side that was already exported on its own", () => {
  const doc = (documentId: string, side: "front" | "back") => ({
    requirementId: "req-ae",
    documentType: "residence_permit",
    documentId,
    status: "verified" as const,
    side,
  });

  test("both verified, only the Vorseite exported earlier: held, with an explanation, both rows non-transferable", () => {
    const holds = describePairHolds([doc("f", "front"), doc("b", "back")], { f: "exported", b: "not_exported" });

    expect(holds).toEqual([
      {
        kind: "partially_exported",
        documentTypeLabel: "Aufenthaltstitel",
        reasons: ["Vorseite wurde bereits einzeln an zvoove übertragen"],
        heldDocumentIds: ["f", "b"],
      },
    ]);
  });

  test("a combined export (both exported) or nothing exported is not a hold", () => {
    expect(describePairHolds([doc("f", "front"), doc("b", "back")], { f: "exported", b: "exported" })).toEqual([]);
    expect(describePairHolds([doc("f", "front"), doc("b", "back")], { f: "not_exported", b: "not_exported" })).toEqual([]);
  });
});
