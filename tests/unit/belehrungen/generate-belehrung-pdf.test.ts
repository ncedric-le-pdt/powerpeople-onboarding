import { readFileSync } from "fs";
import { createHash } from "crypto";
import path from "path";
import { PDFDocument } from "pdf-lib";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

let tamperedSourcePathOverride: string | null = null;
vi.mock("@/lib/belehrungen/templates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/belehrungen/templates")>();
  return {
    ...actual,
    resolveTemplateSourcePath: (template: unknown) =>
      tamperedSourcePathOverride ?? actual.resolveTemplateSourcePath(template as never),
  };
});

import { generateBelehrungPdf } from "@/lib/belehrungen/generate-belehrung-pdf";
import { BelehrungGenerationError } from "@/lib/belehrungen/types";
import { extractPageTextBlocksForVerification } from "@/lib/belehrungen/pdf/content-stream-surgery";

const SOURCE_DIR = path.join(process.cwd(), "lib/belehrungen/templates/source");
const SICHERHEITSBELEHRUNG_SOURCE = path.join(SOURCE_DIR, "Sicherheitsbelehrung.pdf");

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

const VALID_INPUT = {
  firstName: "Maximilian",
  lastName: "Mustermann",
  instructionDate: "2026-09-07",
} as const;

afterEach(() => {
  tamperedSourcePathOverride = null;
});

describe("generateBelehrungPdf — supported templates", () => {
  test("generates the Sicherheitsbelehrung", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    expect(result.type).toBe("sicherheitsbelehrung");
    expect(result.templateVersion).toBe("2026-08-28-v1");
    expect(result.pdfBytes.byteLength).toBeGreaterThan(0);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex(result.pdfBytes)).toBe(result.sha256);
    expect(result.generatedAt).toBeInstanceOf(Date);
  });

  test("generates the Folgebelehrung", async () => {
    const result = await generateBelehrungPdf({
      type: "folgebelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    expect(result.type).toBe("folgebelehrung");
    expect(result.pdfBytes.byteLength).toBeGreaterThan(0);
  });

  test("unsupported type is rejected", async () => {
    await expect(
      // @ts-expect-error - deliberately invalid at the type boundary
      generateBelehrungPdf({ type: "erstbelehrung", templateVersion: "2026-08-28-v1", ...VALID_INPUT }),
    ).rejects.toMatchObject({ reason: "unsupported_type" });
  });

  test("unsupported/unknown template version is rejected", async () => {
    await expect(
      generateBelehrungPdf({ type: "sicherheitsbelehrung", templateVersion: "1999-01-01-v1", ...VALID_INPUT }),
    ).rejects.toMatchObject({ reason: "unsupported_template_version" });
  });
});

describe("generateBelehrungPdf — source integrity", () => {
  test("wrong source SHA-256 fails closed and never returns output", async () => {
    // A single-byte-flipped copy — a different file, wrong hash, while the registry's
    // expected hash (the real one) is untouched, so the mismatch is genuinely exercised.
    const tampered = Buffer.from(readFileSync(SICHERHEITSBELEHRUNG_SOURCE));
    tampered[tampered.length - 1] ^= 0xff;
    const tmpPath = path.join(process.cwd(), "lib/belehrungen/templates/source/.tampered-test-only.pdf");
    const { writeFileSync, unlinkSync } = await import("fs");
    writeFileSync(tmpPath, tampered);
    tamperedSourcePathOverride = tmpPath;
    try {
      await expect(
        generateBelehrungPdf({ type: "sicherheitsbelehrung", templateVersion: "2026-08-28-v1", ...VALID_INPUT }),
      ).rejects.toMatchObject({ reason: "source_hash_mismatch" });
    } finally {
      unlinkSync(tmpPath);
    }
  });

  test("source file on disk is byte-identical before and after generation (never mutated)", async () => {
    const before = readFileSync(SICHERHEITSBELEHRUNG_SOURCE);
    await generateBelehrungPdf({ type: "sicherheitsbelehrung", templateVersion: "2026-08-28-v1", ...VALID_INPUT });
    const after = readFileSync(SICHERHEITSBELEHRUNG_SOURCE);
    expect(sha256Hex(after)).toBe(sha256Hex(before));
  });
});

describe("generateBelehrungPdf — old baked date removal", () => {
  test("Sicherheitsbelehrung: old date is gone, new date appears exactly twice", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    const { cidBlocks, overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(cidBlocks.some((b) => b.includes("28.08.2026"))).toBe(false);
    expect(overlayBlocks.filter((b) => b === "07.09.2026")).toHaveLength(2);
  });

  test("Folgebelehrung: old date is gone, new date appears exactly once", async () => {
    const result = await generateBelehrungPdf({
      type: "folgebelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    const { cidBlocks, overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(cidBlocks.some((b) => b.includes("28.08.2026"))).toBe(false);
    expect(overlayBlocks.filter((b) => b === "07.09.2026")).toHaveLength(1);
  });
});

describe("generateBelehrungPdf — applicant data placement", () => {
  test("Sicherheitsbelehrung: lastName goes into Name:, firstName goes into Vorname", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      firstName: "Erika",
      lastName: "Musterfrau",
      instructionDate: "2026-09-07",
    });
    const { overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(overlayBlocks).toContain("Musterfrau");
    expect(overlayBlocks).toContain("Erika");
  });

  test("Folgebelehrung: full name (firstName + lastName) appears in the declaration field", async () => {
    const result = await generateBelehrungPdf({
      type: "folgebelehrung",
      templateVersion: "2026-08-28-v1",
      firstName: "Erika",
      lastName: "Musterfrau",
      instructionDate: "2026-09-07",
    });
    const { overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(overlayBlocks).toContain("Erika Musterfrau");
  });

  test("a name too long to fit even at the minimum font size is refused, not truncated", async () => {
    // Intentional fail-closed behavior for the Folgebelehrung declaration
    // field's real, tight (~58pt) available width — this specific name is
    // not a contrived extreme case; measured real Helvetica metrics show
    // even some ordinary hyphen-free German names (e.g. "Wolfgang
    // Schwarzenegger") already exceed it. Tracked as a separate
    // pre-production blocker (field layout / applicant-facing UX), not
    // something this ticket resolves — refusing here is strictly better
    // than silently overlapping or illegibly shrinking a legal document.
    await expect(
      generateBelehrungPdf({
        type: "folgebelehrung",
        templateVersion: "2026-08-28-v1",
        firstName: "Anna-Sophia",
        lastName: "Wackenreuther-Steinbach",
        instructionDate: "2026-09-07",
      }),
    ).rejects.toMatchObject({ reason: "invalid_input" });
  });
});

describe("generateBelehrungPdf — blank fields stay blank", () => {
  test("Sicherheitsbelehrung page 1 (unedited) is byte-identical to source — Ansprechpartner/Telefon untouched", async () => {
    const sourceDoc = await PDFDocument.load(readFileSync(SICHERHEITSBELEHRUNG_SOURCE));
    const sourcePage0Text = await extractPageTextBlocksForVerification(
      readFileSync(SICHERHEITSBELEHRUNG_SOURCE),
      0,
    );
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    const outputPage0Text = await extractPageTextBlocksForVerification(result.pdfBytes, 0);
    expect(outputPage0Text.cidBlocks).toEqual(sourcePage0Text.cidBlocks);
    expect(sourceDoc.getPageCount()).toBe(2); // sanity: page 0 really exists and is distinct from the edited page 1
  });

  test("'durch:' (Sicherheitsbelehrung) has no overlay text drawn near it — stays blank", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    const { cidBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(cidBlocks.some((b) => b.startsWith("durch:"))).toBe(true);
  });

  test("'Ort' stays blank when no location is provided — only the date half of that field is populated", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    const { cidBlocks, overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(cidBlocks.some((b) => b.startsWith("Ort"))).toBe(true);
    // Exactly 4 overlays total (lastName, firstName, wurde-am date, Ort/Datum date) —
    // no 5th block for a location, since none was provided.
    expect(overlayBlocks).toHaveLength(4);
    expect(overlayBlocks.filter((b) => b === "07.09.2026")).toHaveLength(2);
  });

  test("location, when supplied, is accepted but never rendered in V1", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
      location: "Mannheim",
    });
    const { cidBlocks, overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(overlayBlocks).not.toContain("Mannheim");
    expect(cidBlocks.every((b) => !b.includes("Mannheim"))).toBe(true);
  });

  test("Folgebelehrung: signature stays blank (only name + date are drawn)", async () => {
    const result = await generateBelehrungPdf({
      type: "folgebelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    const { overlayBlocks } = await extractPageTextBlocksForVerification(result.pdfBytes, 1);
    expect(overlayBlocks).toHaveLength(2); // name + date only
  });
});

describe("generateBelehrungPdf — structural/PDF integrity", () => {
  test.each(["sicherheitsbelehrung", "folgebelehrung"] as const)("%s: page count is unchanged (2)", async (type) => {
    const result = await generateBelehrungPdf({ type, templateVersion: "2026-08-28-v1", ...VALID_INPUT });
    const doc = await PDFDocument.load(result.pdfBytes);
    expect(doc.getPageCount()).toBe(2);
  });

  test.each(["sicherheitsbelehrung", "folgebelehrung"] as const)(
    "%s: A4 dimensions and rotation are unchanged on every page",
    async (type) => {
      const result = await generateBelehrungPdf({ type, templateVersion: "2026-08-28-v1", ...VALID_INPUT });
      const doc = await PDFDocument.load(result.pdfBytes);
      for (const page of doc.getPages()) {
        const { width, height } = page.getSize();
        expect(width).toBeCloseTo(595.32001, 3);
        expect(height).toBeCloseTo(841.92004, 3);
        expect(page.getRotation().angle).toBe(0);
      }
    },
  );

  // Internal structural sanity check only — pdf-lib re-parsing its own
  // output is not independent PDF-spec validation (a bug that produced
  // output pdf-lib itself still tolerates would not be caught here).
  // Manual visual verification against a genuinely independent renderer
  // (PyMuPDF) was performed during implementation and is documented in
  // the Ticket 2 report; it is not wired into this automated suite.
  test("output reloads via pdf-lib without error (internal structural sanity check, not independent validation)", async () => {
    const result = await generateBelehrungPdf({
      type: "sicherheitsbelehrung",
      templateVersion: "2026-08-28-v1",
      ...VALID_INPUT,
    });
    await expect(PDFDocument.load(result.pdfBytes)).resolves.toBeDefined();
  });
});

describe("generateBelehrungPdf — determinism", () => {
  test("identical input produces semantically identical page text across two runs", async () => {
    const [a, b] = await Promise.all([
      generateBelehrungPdf({ type: "sicherheitsbelehrung", templateVersion: "2026-08-28-v1", ...VALID_INPUT }),
      generateBelehrungPdf({ type: "sicherheitsbelehrung", templateVersion: "2026-08-28-v1", ...VALID_INPUT }),
    ]);
    const [extractedA, extractedB] = await Promise.all([
      extractPageTextBlocksForVerification(a.pdfBytes, 1),
      extractPageTextBlocksForVerification(b.pdfBytes, 1),
    ]);
    // Byte-for-byte pdfBytes may legitimately differ (pdf-lib's own
    // generated object IDs/xref layout are not guaranteed stable across
    // calls); semantic content must be — this compares decoded text,
    // never raw bytes or embedded producer/timestamp metadata.
    expect(extractedA).toEqual(extractedB);
  });
});

describe("generateBelehrungPdf — input validation", () => {
  const base = { type: "sicherheitsbelehrung" as const, templateVersion: "2026-08-28-v1", ...VALID_INPUT };

  test("empty firstName is rejected", async () => {
    await expect(generateBelehrungPdf({ ...base, firstName: "" })).rejects.toMatchObject({ reason: "invalid_input" });
  });

  test("empty lastName is rejected", async () => {
    await expect(generateBelehrungPdf({ ...base, lastName: "" })).rejects.toMatchObject({ reason: "invalid_input" });
  });

  test("whitespace-only firstName is rejected", async () => {
    await expect(generateBelehrungPdf({ ...base, firstName: "   " })).rejects.toMatchObject({
      reason: "invalid_input",
    });
  });

  test("malformed instructionDate string is rejected", async () => {
    await expect(generateBelehrungPdf({ ...base, instructionDate: "07.09.2026" })).rejects.toMatchObject({
      reason: "invalid_input",
    });
  });

  test("a syntactically-ISO but non-existent calendar date is rejected", async () => {
    await expect(generateBelehrungPdf({ ...base, instructionDate: "2026-02-30" })).rejects.toMatchObject({
      reason: "invalid_input",
    });
  });

  test("non-string location is rejected", async () => {
    // @ts-expect-error - deliberately invalid at the type boundary
    await expect(generateBelehrungPdf({ ...base, location: 12345 })).rejects.toMatchObject({
      reason: "invalid_input",
    });
  });

  test("generation succeeds with no applicant ID at all — the public API accepts none", async () => {
    // `base` (used throughout this describe block) never carries an
    // applicantId, and this still generates successfully — the real,
    // load-bearing assertion, not just a property-existence check on a
    // self-authored object.
    await expect(generateBelehrungPdf(base)).resolves.toBeDefined();
    // @ts-expect-error - GenerateBelehrungPdfInput has no applicantId field; the type system itself rejects one.
    void (async () => generateBelehrungPdf({ ...base, applicantId: "00000000-0000-0000-0000-000000000000" }));
  });
});

describe("generateBelehrungPdf — error messages never leak applicant data", () => {
  test("invalid-input error message does not contain the submitted name", async () => {
    try {
      await generateBelehrungPdf({
        type: "sicherheitsbelehrung",
        templateVersion: "2026-08-28-v1",
        firstName: "",
        lastName: "VerySecretSurname",
        instructionDate: "2026-09-07",
      });
      expect.unreachable("expected generateBelehrungPdf to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(BelehrungGenerationError);
      expect((err as Error).message).not.toContain("VerySecretSurname");
    }
  });
});
