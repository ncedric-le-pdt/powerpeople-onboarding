import { describe, expect, test } from "vitest";
import {
  describeAccessEvent,
  formatBerlinDate,
  formatBerlinDateTime,
  formatFieldValue,
  formatFileSize,
  formatUtcDateTime,
} from "@/lib/receipt/format";
import { mapReceiptRow, receiptFilename, toStoredRef, type ReceiptRow } from "@/lib/receipt/receipt-view";
import { sanitizeForFont, wrapText } from "@/lib/receipt/pdf-writer";
import type { SnapshotField } from "@/lib/receipt/snapshot";

const field = (overrides: Partial<SnapshotField>): SnapshotField => ({ id: "x", label: "X", status: "answered", ...overrides });

describe("time presentation", () => {
  test("Berlin time follows daylight saving, UTC is shown alongside", () => {
    expect(formatBerlinDateTime("2026-10-14T08:30:15.123456Z")).toBe("14.10.2026 10:30:15 MESZ");
    expect(formatBerlinDateTime("2026-12-01T08:30:15.000000Z")).toBe("01.12.2026 09:30:15 MEZ");
    expect(formatUtcDateTime("2026-10-14T08:30:15.123456Z")).toBe("14.10.2026 08:30:15 UTC");
  });

  test("the Berlin calendar date can differ from the UTC date", () => {
    expect(formatBerlinDate("2026-10-14T23:30:00.000000Z")).toBe("15.10.2026");
    expect(receiptFilename("2026-10-14T23:30:00.000000Z")).toBe("Einreichungsnachweis_2026-10-15.pdf");
    expect(receiptFilename("2026-03-29T00:30:00.000000Z")).toBe("Einreichungsnachweis_2026-03-29.pdf");
  });

  test("the controlled file name never carries applicant data", () => {
    expect(receiptFilename("2026-10-14T08:30:15.123456Z")).toMatch(/^Einreichungsnachweis_\d{4}-\d{2}-\d{2}\.pdf$/);
  });
});

describe("field values", () => {
  test("answers are shown as entered; dates in German format; labels for options and booleans", () => {
    expect(formatFieldValue(field({ value: "Zoë Łukasz" }))).toEqual({ value: "Zoë Łukasz" });
    expect(formatFieldValue(field({ value: "1990-05-17" })).value).toBe("17.05.1990");
    expect(formatFieldValue(field({ value: true, value_label: "Ja" })).value).toBe("Ja");
    expect(formatFieldValue(field({ value: false })).value).toBe("Nein");
    expect(formatFieldValue(field({ value: 5 })).value).toBe("5");
    expect(formatFieldValue(field({ value: "self", value_label: "Selbst versichert", value_offered: true })).value).toBe("Selbst versichert");
  });

  test("an option that is no longer offered is marked, not silently relabelled", () => {
    expect(formatFieldValue(field({ value: "old", value_label: "Alter Wert", value_offered: false })).value).toBe(
      "Alter Wert (frühere Auswahlmöglichkeit)",
    );
  });

  test("absent values are explicit and never invented", () => {
    expect(formatFieldValue(field({ status: "not_answered", required: true })).value).toBe("Nicht beantwortet");
    expect(formatFieldValue(field({ status: "not_answered", required: false })).value).toBe("Keine Angabe");
    expect(formatFieldValue(field({ status: "not_answered", empty_label: "nicht veröffentlicht" })).value).toBe("nicht veröffentlicht");
    expect(formatFieldValue(field({ status: "not_applicable" })).value).toBe("Nicht anwendbar (Frage wurde nicht gestellt)");
  });

  test("a derived value is flagged as automatically determined", () => {
    expect(formatFieldValue(field({ status: "derived", value: "COBADEFFXXX" }))).toEqual({
      value: "COBADEFFXXX",
      note: "Automatisch ermittelt, nicht vom Bewerber eingegeben.",
    });
  });

  test("sensitive values are never masked", () => {
    expect(formatFieldValue(field({ value: "DE89370400440532013000", sensitivity: "financial" })).value).toBe("DE89370400440532013000");
  });
});

describe("access evidence labels", () => {
  test("inferred bases are always labelled 'abgeleitet'; recorded references are not", () => {
    for (const basis of ["inferred_shape", "inferred_residual"]) {
      expect(describeAccessEvent({ status: "recorded", method: "self_start", basis, at: "2026-10-14T08:00:00.000000Z" })).toContain("abgeleitet");
    }
    const recorded = describeAccessEvent({ status: "recorded", method: "invitation_link", basis: "recorded_reference", at: "2026-10-14T08:00:00.000000Z" });
    expect(recorded).toContain("aufgezeichnet");
    expect(recorded).not.toContain("abgeleitet");
    expect(describeAccessEvent({ status: "not_recorded" })).toBe("Nicht erfasst");
  });

  test("an unknown method or basis is shown as unknown, never as a verified one", () => {
    const text = describeAccessEvent({ status: "recorded", method: "telepathy", basis: "magic" });
    expect(text).toContain("Unbekannt");
    expect(text).toContain("nicht bestimmbar");
  });
});

describe("file size", () => {
  test.each([
    [null, "–"],
    [512, "512 B"],
    [2048, "2,0 KB"],
    [5 * 1024 * 1024, "5,0 MB"],
  ])("%s -> %s", (input, expected) => {
    expect(formatFileSize(input)).toBe(expected);
  });
});

describe("receipt rows", () => {
  const row: ReceiptRow = {
    state: "finalized",
    receipt_id: "r1",
    submission_id: "s1",
    submitted_at: "2026-10-14T08:30:15.123456Z",
    evidence_level: "confirmed",
    form_version: "2026-10-26-v2",
    generator_version: "receipt-pdf/1",
    finalized_at: "2026-10-14T08:31:00Z",
    byte_size: 1234,
    pdf_sha256: "a".repeat(64),
    storage_path: "app/r1-tok.pdf",
    attempt_count: 1,
    failure_code: null,
    lease_expired: false,
    export_state: "exported",
  };

  test("the UI view carries neither storage path nor checksum", () => {
    const view = mapReceiptRow(row)!;
    expect(view.state).toBe("finalized");
    expect(view.exportState).toBe("exported");
    expect(Object.keys(view).join()).not.toMatch(/path|sha|storage/i);
  });

  test("only a finalized receipt has a stored reference", () => {
    expect(toStoredRef("app", row)).toEqual({
      receiptId: "r1",
      applicantId: "app",
      storagePath: "app/r1-tok.pdf",
      pdfSha256: "a".repeat(64),
      byteSize: 1234,
      submittedAt: "2026-10-14T08:30:15.123456Z",
    });
    for (const state of ["pending", "generating", "failed", "not_available"]) {
      expect(toStoredRef("app", { ...row, state })).toBeNull();
    }
    expect(toStoredRef("app", { ...row, storage_path: null })).toBeNull();
  });

  test("an unknown state or export state is not trusted", () => {
    expect(mapReceiptRow({ ...row, state: "published" })).toBeNull();
    expect(mapReceiptRow({ ...row, export_state: "weird" })!.exportState).toBe("not_exported");
    expect(mapReceiptRow({ ...row, evidence_level: "other" })!.evidenceLevel).toBeNull();
  });
});

describe("text layout helpers", () => {
  const fakeFont = {
    widthOfTextAtSize: (text: string, size: number) => text.length * size * 0.5,
    getCharacterSet: () => Array.from("abcdefgh ").map((c) => c.codePointAt(0)!),
  } as never;

  test("wraps at word boundaries and breaks tokens wider than the column", () => {
    expect(wrapText("aaa bbb ccc", fakeFont, 10, 30)).toEqual(["aaa", "bbb", "ccc"]);
    const lines = wrapText("a".repeat(30), fakeFont, 10, 50);
    expect(lines.every((line) => line.length <= 10)).toBe(true);
    expect(lines.join("")).toBe("a".repeat(30));
  });

  test("keeps empty lines and explicit line breaks", () => {
    expect(wrapText("aa\n\nbb", fakeFont, 10, 100)).toEqual(["aa", "", "bb"]);
  });

  test("characters the font cannot draw are replaced and reported; control characters vanish", () => {
    expect(sanitizeForFont(fakeFont, "abz")).toEqual({ text: "ab?", replaced: true });
    expect(sanitizeForFont(fakeFont, "a\u0000b\tc")).toEqual({ text: "ab c", replaced: false });
  });
});
