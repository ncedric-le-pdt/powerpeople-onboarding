import { describe, expect, test } from "vitest";
import {
  combinedExportFilename,
  controlledExportFilename,
  isSidedDocumentType,
  staffCombinedDocumentLabel,
  staffDocumentLabel,
  toDocumentSide,
  DOCUMENT_SIDE_LABEL,
  STAFF_DOCUMENT_SIDE_LABEL,
} from "@/lib/onboarding/document-sides";
import {
  MAX_DOCUMENT_FILE_SIZE_BYTES,
  MAX_DOCUMENT_FILE_SIZE_LABEL,
  resolveMaxDocumentFileSizeBytes,
  DOCUMENT_UPLOAD_REQUIREMENTS_TEXT,
  formatFileSizeMb,
  oversizedFileMessage,
  COMPRESSION_PRIVACY_WARNING,
} from "@/lib/onboarding/document-limits";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";

describe("document sides", () => {
  test("only the two permit types have sides, and both allow exactly two files in the catalog", () => {
    expect(isSidedDocumentType("residence_permit")).toBe(true);
    expect(isSidedDocumentType("work_permit")).toBe(true);
    for (const type of ["school_certificate", "university_enrollment_certificate", "infection_protection_instruction", "identity_document"]) {
      expect(isSidedDocumentType(type)).toBe(false);
    }
    for (const definition of DOCUMENT_REQUIREMENT_DEFINITIONS.filter((d) => isSidedDocumentType(d.documentType))) {
      expect(definition.maxFiles).toBe(2); // one slot per side
    }
  });

  test("toDocumentSide accepts only front/back", () => {
    expect(toDocumentSide("front")).toBe("front");
    expect(toDocumentSide("back")).toBe("back");
    for (const bad of [null, undefined, "left", "", 1]) expect(toDocumentSide(bad)).toBeNull();
  });

  test("labels", () => {
    expect(DOCUMENT_SIDE_LABEL).toEqual({ front: "Vorderseite", back: "Rückseite" });
  });

  test("staff (Office, Lohn) read Vorseite / Rückseite; the applicant-facing label is unchanged", () => {
    expect(STAFF_DOCUMENT_SIDE_LABEL).toEqual({ front: "Vorseite", back: "Rückseite" });
    expect(DOCUMENT_SIDE_LABEL.front).toBe("Vorderseite");
  });

  test.each([
    ["Aufenthaltstitel", "front", "Aufenthaltstitel – Vorseite"],
    ["Aufenthaltstitel", "back", "Aufenthaltstitel – Rückseite"],
    ["Arbeitserlaubnis", "front", "Arbeitserlaubnis – Vorseite"],
    ["Arbeitserlaubnis", "back", "Arbeitserlaubnis – Rückseite"],
    ["Aufenthaltstitel", null, "Aufenthaltstitel"],
    ["Aufenthaltstitel", undefined, "Aufenthaltstitel"],
  ] as const)("staffDocumentLabel(%s, %s) -> %s", (label, side, expected) => {
    expect(staffDocumentLabel(label, side)).toBe(expected);
  });

  test("a combined pair is labelled with both sides", () => {
    expect(staffCombinedDocumentLabel("Aufenthaltstitel")).toBe("Aufenthaltstitel – Vorseite + Rückseite");
  });

  test("the combined export file is named after the document, without a side", () => {
    expect(combinedExportFilename("residence_permit")).toBe("Aufenthaltstitel.pdf");
    expect(combinedExportFilename("work_permit")).toBe("Arbeitserlaubnis.pdf");
    expect(combinedExportFilename("school_certificate")).toBeNull();
  });
});

describe("controlledExportFilename — descriptive, ASCII, independent of the applicant's own file name", () => {
  const base = { mimeType: "application/pdf", documentId: "1a2b3c4d-0000-4000-8000-000000000000" };

  test.each([
    ["residence_permit", "front", "application/pdf", "Aufenthaltstitel-Vorseite.pdf"],
    ["residence_permit", "back", "image/jpeg", "Aufenthaltstitel-Rueckseite.jpg"],
    ["work_permit", "front", "image/png", "Arbeitserlaubnis-Vorseite.png"],
    ["work_permit", "back", "application/pdf", "Arbeitserlaubnis-Rueckseite.pdf"],
  ] as const)("%s %s %s -> %s", (documentType, side, mimeType, expected) => {
    expect(controlledExportFilename({ documentType, side, mimeType, documentId: base.documentId })).toBe(expected);
  });

  test("an older file without a side gets a short id so two such files stay apart", () => {
    expect(controlledExportFilename({ documentType: "residence_permit", side: null, ...base })).toBe("Aufenthaltstitel-1a2b3c4d.pdf");
    expect(
      controlledExportFilename({ documentType: "residence_permit", side: null, mimeType: "application/pdf", documentId: "ffffffff-0000-4000-8000-000000000000" }),
    ).toBe("Aufenthaltstitel-ffffffff.pdf");
  });

  test("every other document type keeps its original name (null = no rename)", () => {
    for (const type of ["school_certificate", "university_enrollment_certificate", "infection_protection_instruction"]) {
      expect(controlledExportFilename({ documentType: type, side: null, ...base })).toBeNull();
    }
  });

  test("an unknown MIME type is never given a made-up extension", () => {
    expect(controlledExportFilename({ documentType: "residence_permit", side: "front", mimeType: "application/x-unknown", documentId: base.documentId })).toBeNull();
  });

  test("names are plain ASCII", () => {
    expect(controlledExportFilename({ documentType: "residence_permit", side: "back", ...base })).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe("document limits — one source of truth, shown limit equals the technical limit", () => {
  test("the default ceiling is exactly 9 MB (9,437,184 bytes) as shown to applicants", () => {
    expect(MAX_DOCUMENT_FILE_SIZE_BYTES).toBe(9_437_184);
    expect(MAX_DOCUMENT_FILE_SIZE_LABEL).toBe("9 MB");
    expect(DOCUMENT_UPLOAD_REQUIREMENTS_TEXT).toBe("Erlaubt: PDF, JPG oder PNG, höchstens 9 MB.");
  });

  test.each([
    [undefined, 9_437_184],
    ["", 9_437_184],
    ["abc", 9_437_184],
    ["-5", 9_437_184],
    ["5000000", 5_000_000],
    ["100", 1_048_576], // below the floor
    ["20000000", 10_485_760], // never above the storage hard cap
    [" 8388608 ", 8_388_608],
  ])("the upload ceiling is configurable but bounded: %s -> %i", (raw, expected) => {
    expect(resolveMaxDocumentFileSizeBytes(raw)).toBe(expected);
  });

  test.each([
    [0, "0 MB"],
    [1_048_576, "1 MB"],
    [10_002_671, "9,5 MB"], // the production file: under the limit, shown honestly
    [13_000_000, "12,4 MB"],
    [10_485_760, "10 MB"],
    [10_485_761, "10 MB"],
    [9_437_184, "9 MB"],
    [200 * 1_048_576, "200 MB"],
  ])("formatFileSizeMb(%i) = %s", (bytes, expected) => {
    expect(formatFileSizeMb(bytes)).toBe(expected);
  });

  test("the oversize message names the actual size and the limit in MB and bytes", () => {
    const message = oversizedFileMessage(13_000_000);
    expect(message).toContain("12,4 MB");
    expect(message).toContain("9 MB");
    expect(message).toContain("9.437.184 Bytes");
  });

  test("nothing in the applicant-facing limit texts invents a Zvoove limit", () => {
    expect(`${DOCUMENT_UPLOAD_REQUIREMENTS_TEXT}${oversizedFileMessage(1)}`).not.toMatch(/zvoove/i);
  });

  test("the privacy warning names the risk of online compression sites", () => {
    expect(COMPRESSION_PRIVACY_WARNING).toMatch(/unbekannte Online-Seiten/);
  });
});
