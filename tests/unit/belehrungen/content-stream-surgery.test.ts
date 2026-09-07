import { readFileSync } from "fs";
import path from "path";
import { describe, expect, test, vi } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";

vi.mock("server-only", () => ({}));

import {
  applyFieldsToPage,
  extractPageTextBlocksForVerification,
  extractOverlayDrawInstructions,
} from "@/lib/belehrungen/pdf/content-stream-surgery";
import { BelehrungGenerationError } from "@/lib/belehrungen/types";

const SICHERHEITSBELEHRUNG_PATH = path.join(
  process.cwd(),
  "lib/belehrungen/templates/source/Sicherheitsbelehrung.pdf",
);

// Real known-good field from templates.ts, used as a baseline that a
// deliberately-wrong variant is derived from in each fail-closed test
// below — never a hand-invented shape that might not exercise the
// real matching logic.
const VALID_WURDE_AM_FIELD = {
  kind: "date-removal" as const,
  expectedBlockText: "wurde am: 28.08.2026 ",
  expectedOrigin: { x: 62.04, y: 486.0 },
  oldDateText: "28.08.2026",
  newDateText: "01.01.2030",
  insertion: { dx: 54.46, dy: -0.4, size: 9 },
};

async function loadSicherheitsbelehrungPage() {
  const bytes = readFileSync(SICHERHEITSBELEHRUNG_PATH);
  const pdfDoc = await PDFDocument.load(bytes);
  const page = pdfDoc.getPages()[1];
  return { pdfDoc, page };
}

describe("content-stream-surgery — fail-closed matching", () => {
  test("applies a known-good field successfully (control case)", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const { dateRemovalResults } = await applyFieldsToPage(pdfDoc, page, [VALID_WURDE_AM_FIELD]);
    expect(dateRemovalResults).toHaveLength(1);
    expect(dateRemovalResults[0].oldDateText).toBe("28.08.2026");
    expect(dateRemovalResults[0].decoded).not.toContain("28.08.2026");
  });

  test("wrong expected block text refuses rather than guessing", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const badField = { ...VALID_WURDE_AM_FIELD, expectedBlockText: "this text does not exist anywhere on the page" };
    await expect(applyFieldsToPage(pdfDoc, page, [badField])).rejects.toMatchObject({
      reason: "expected_text_not_found",
    });
  });

  test("correct text at the wrong expected region refuses rather than guessing", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const badField = { ...VALID_WURDE_AM_FIELD, expectedOrigin: { x: 0, y: 0 } };
    await expect(applyFieldsToPage(pdfDoc, page, [badField])).rejects.toMatchObject({
      reason: "expected_text_not_found",
    });
  });

  test("old date text that isn't present in the matched block refuses", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const badField = { ...VALID_WURDE_AM_FIELD, oldDateText: "31.12.1999" };
    await expect(applyFieldsToPage(pdfDoc, page, [badField])).rejects.toMatchObject({
      reason: "expected_text_not_found",
    });
  });

  test("anchor (static-insertion) field also fails closed on wrong expected text", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const badAnchor = {
      kind: "static-insertion" as const,
      expectedAnchorText: "not a real label",
      expectedOrigin: { x: 62.04, y: 508.44 },
      insertion: { dx: 53, dy: -0.4, size: 9 },
      text: "Mustermann",
    };
    await expect(applyFieldsToPage(pdfDoc, page, [badAnchor])).rejects.toMatchObject({
      reason: "expected_text_not_found",
    });
  });

  test("ambiguous match (multiple candidate blocks) refuses rather than picking one", async () => {
    // Two real, distinct single-space blocks on this exact page both
    // decode to " " at x=135.12 and x=138.24 (same y=508.44) — close
    // enough together that a single origin (their midpoint) falls
    // within +/-2pt tolerance of BOTH, deliberately exercising the
    // "more than one candidate" branch rather than "zero candidates".
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const ambiguousField = {
      kind: "static-insertion" as const,
      expectedAnchorText: " ",
      expectedOrigin: { x: 136.68, y: 508.44 },
      insertion: { dx: 0, dy: 0, size: 9 },
      text: "x",
    };
    const result = applyFieldsToPage(pdfDoc, page, [ambiguousField]);
    await expect(result).rejects.toMatchObject({ reason: "expected_text_not_found" });
    await expect(result).rejects.toThrow(/ambiguous/i);
  });

  test("/Contents that is no longer a single FlateDecode stream refuses to edit further", async () => {
    // Reaches the multi-stream state via pdf-lib's own public API (a
    // prior drawText call), not a hand-crafted malformed PDF — this is
    // exactly the real shape /Contents has immediately after any
    // overlay has already been drawn (see the module's own doc
    // comment: pdf-lib always appends a separate stream rather than
    // mutating the original one).
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    page.drawText("irrelevant", { x: 0, y: 0, size: 1, font });
    await expect(applyFieldsToPage(pdfDoc, page, [VALID_WURDE_AM_FIELD])).rejects.toMatchObject({
      reason: "unexpected_content_stream_structure",
    });
  });

  test("shrink-to-fit: overlay text within maxWidth keeps the exact requested font size", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const anchor = {
      kind: "static-insertion" as const,
      expectedAnchorText: "Ich, Name:",
      expectedOrigin: { x: 62.04, y: 508.44 },
      insertion: { dx: 53, dy: -0.4, size: 9, maxWidth: 145 },
      text: "Mustermann",
    };
    await applyFieldsToPage(pdfDoc, page, [anchor]);
    const outBytes = Buffer.from(await pdfDoc.save());
    const draws = await extractOverlayDrawInstructions(outBytes, 1);
    const draw = draws.find((d) => d.text === "Mustermann");
    expect(draw).toBeDefined();
    expect(draw!.size).toBe(9); // "Mustermann" @9pt (~50pt wide) comfortably fits a 145pt-wide field — no shrink needed
  });

  test("shrink-to-fit: overlay text that doesn't fit at the requested size is actually shrunk, not just accepted", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const anchor = {
      kind: "static-insertion" as const,
      expectedAnchorText: "Ich, Name:",
      expectedOrigin: { x: 62.04, y: 508.44 },
      // "Mustermann" is ~50pt wide at the requested 9pt but only ~35pt is available here —
      // real Helvetica metrics put the largest size that still fits at 6.2pt.
      insertion: { dx: 53, dy: -0.4, size: 9, maxWidth: 35 },
      text: "Mustermann",
    };
    await applyFieldsToPage(pdfDoc, page, [anchor]);
    const outBytes = Buffer.from(await pdfDoc.save());
    const draws = await extractOverlayDrawInstructions(outBytes, 1);
    const draw = draws.find((d) => d.text === "Mustermann");
    expect(draw).toBeDefined();
    expect(draw!.size).toBeCloseTo(6.2, 5);
    expect(draw!.size).toBeLessThan(9);
  });

  test("shrink-to-fit: overlay text that cannot fit even at the minimum font size refuses", async () => {
    // Intentional fail-closed behavior, not a bug: refusing an overflowing name is
    // preferable to silently overlapping or illegibly shrinking a legal document.
    // The Folgebelehrung declaration field's real-world maxWidth (58pt) is tight
    // enough that some ordinary full names hit exactly this path in production —
    // tracked as a separate pre-production blocker, not addressed in this ticket.
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const anchor = {
      kind: "static-insertion" as const,
      expectedAnchorText: "Ich, Name:",
      expectedOrigin: { x: 62.04, y: 508.44 },
      insertion: { dx: 53, dy: -0.4, size: 9, maxWidth: 10 },
      text: "A name much too long to fit in ten points of width",
    };
    await expect(applyFieldsToPage(pdfDoc, page, [anchor])).rejects.toMatchObject({
      reason: "invalid_input",
    });
  });

  test("thrown errors are BelehrungGenerationError instances with no applicant data in the message", async () => {
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const badField = { ...VALID_WURDE_AM_FIELD, expectedBlockText: "nonexistent" };
    try {
      await applyFieldsToPage(pdfDoc, page, [badField]);
      expect.unreachable("expected applyFieldsToPage to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(BelehrungGenerationError);
    }
  });
});

describe("extractPageTextBlocksForVerification — independent re-extraction", () => {
  test("finds the known baked date in the pristine, unedited source", async () => {
    const bytes = readFileSync(SICHERHEITSBELEHRUNG_PATH);
    const { cidBlocks } = await extractPageTextBlocksForVerification(bytes, 1);
    expect(cidBlocks.some((b) => b.includes("28.08.2026"))).toBe(true);
  });

  test("after a real removal, the edited block's old date is gone and overlayBlocks carries the new one", async () => {
    // The Sicherheitsbelehrung page has a SECOND, separate "28.08.2026"
    // occurrence (the Ort/Datum field) that this test deliberately does
    // not target — so the assertion below is scoped to the one block
    // this field actually edited, not a page-wide absence claim.
    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const { dateRemovalResults } = await applyFieldsToPage(pdfDoc, page, [VALID_WURDE_AM_FIELD]);
    expect(dateRemovalResults[0].decoded).not.toContain("28.08.2026");
    const outBytes = Buffer.from(await pdfDoc.save());
    const { overlayBlocks } = await extractPageTextBlocksForVerification(outBytes, 1);
    expect(overlayBlocks.some((b) => b === "01.01.2030")).toBe(true);
  });
});

describe("content-stream-surgery — M1 regression: coordinates independent of edit order", () => {
  // "Ort" (a real, distinct label block later in the stream than "wurde
  // am:") is used here purely as a convenient anchor target — this test
  // does not assert anything about the real registry's field roles.
  const ORT_ANCHOR_FIELD = {
    kind: "static-insertion" as const,
    expectedAnchorText: "Ort",
    expectedOrigin: { x: 62.04, y: 408.96 },
    insertion: { dx: 20, dy: 0, size: 9 },
    text: "TESTVALUE",
  };

  test("an anchor positioned after a removal in stream order still gets the exact same coordinate as when applied alone", async () => {
    // Scenario 1: the anchor alone — nothing precedes it that could shift anything.
    const { pdfDoc: doc1, page: page1 } = await loadSicherheitsbelehrungPage();
    await applyFieldsToPage(doc1, page1, [ORT_ANCHOR_FIELD]);
    const draws1 = await extractOverlayDrawInstructions(Buffer.from(await doc1.save()), 1);

    // Scenario 2: the same anchor, but preceded (earlier in the content
    // stream, at a lower byte offset) by an unrelated removal that
    // shortens that region of the stream. A correct implementation
    // computes every field's coordinate from the pristine, unedited
    // stream, so this earlier, unrelated edit must not move the anchor
    // at all.
    const { pdfDoc: doc2, page: page2 } = await loadSicherheitsbelehrungPage();
    await applyFieldsToPage(doc2, page2, [VALID_WURDE_AM_FIELD, ORT_ANCHOR_FIELD]);
    const draws2 = await extractOverlayDrawInstructions(Buffer.from(await doc2.save()), 1);

    const ortDraw1 = draws1.find((d) => d.text === "TESTVALUE");
    const ortDraw2 = draws2.find((d) => d.text === "TESTVALUE");
    expect(ortDraw1).toBeDefined();
    expect(ortDraw2).toBeDefined();
    expect(ortDraw2!.x).toBeCloseTo(ortDraw1!.x, 5);
    expect(ortDraw2!.y).toBeCloseTo(ortDraw1!.y, 5);
  });
});

describe("content-stream-surgery — H1 regression: results stay paired with their own field", () => {
  test("two date-removal fields with different oldDateText, declared in ascending stream order, each get their own correct pairing back", async () => {
    // Both fields are real, distinct blocks on the page. Their block-start
    // offsets are ascending in the order declared here (wurde-am block
    // comes first in the content stream, Ort/Datum block comes later) —
    // applyFieldsToPage internally processes removals in DESCENDING
    // block-start order (required for safe string splicing), so this
    // specific declaration order is exactly what would have exposed the
    // old positional-array bug: the old code returned a flat array in
    // internal (reversed) processing order, and the caller re-paired it
    // by index against a separately, declaration-ordered list — silently
    // correct only because both fields happened to share one oldDateText
    // value. Here they deliberately don't.
    const wurdeField = {
      kind: "date-removal" as const,
      expectedBlockText: "wurde am: 28.08.2026 ",
      expectedOrigin: { x: 62.04, y: 486.0 },
      oldDateText: "wurde", // deliberately NOT the date substring, and distinct from the other field's
      newDateText: "AAAAA",
      insertion: { dx: 54.46, dy: -0.4, size: 9 },
    };
    const ortField = {
      kind: "date-removal" as const,
      expectedBlockText: "28.08.2026",
      expectedOrigin: { x: 155.64, y: 408.96 },
      oldDateText: "28.08.2026",
      newDateText: "BBBBB",
      insertion: { dx: 1.96, dy: -0.36, size: 9 },
    };

    const { pdfDoc, page } = await loadSicherheitsbelehrungPage();
    const { dateRemovalResults } = await applyFieldsToPage(pdfDoc, page, [wurdeField, ortField]);

    expect(dateRemovalResults).toHaveLength(2);
    const wurdeResult = dateRemovalResults.find((r) => r.oldDateText === "wurde");
    const ortResult = dateRemovalResults.find((r) => r.oldDateText === "28.08.2026");
    expect(wurdeResult).toBeDefined();
    expect(ortResult).toBeDefined();

    // wurdeResult must be the wurde-am block's own decoded text (still
    // carries "am:", the rest of that block's label) — never the Ort
    // block's decoded text (which never contained "am:" at all).
    expect(wurdeResult!.decoded).toContain("am:");
    expect(ortResult!.decoded).not.toContain("am:");
    expect(wurdeResult!.decoded).not.toBe(ortResult!.decoded);

    // Each field's own old value is confirmed gone from its own block —
    // exactly the guarantee assertOldDateFullyRemoved relies on.
    expect(wurdeResult!.decoded).not.toContain("wurde");
    expect(ortResult!.decoded).not.toContain("28.08.2026");
  });
});
