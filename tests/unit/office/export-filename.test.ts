import { describe, expect, test, vi } from "vitest";
import {
  buildApplicantNameSegment,
  buildExportZipFilename,
  formatExportDate,
  formatExportTime,
  buildBatchExportZipFilename,
} from "@/lib/office/export-filename";

vi.mock("server-only", () => ({}));

describe("buildApplicantNameSegment", () => {
  test("joins first and last name with an underscore", () => {
    expect(buildApplicantNameSegment("Cedric", "Nguefack")).toBe("Cedric_Nguefack");
  });

  test("keeps umlauts and ß as-is (valid on every target platform)", () => {
    expect(buildApplicantNameSegment("Jörg", "Groß")).toBe("Jörg_Groß");
  });

  test("collapses internal whitespace (multi-part names) to a single underscore", () => {
    expect(buildApplicantNameSegment("Anna Maria", "von Muster")).toBe("Anna_Maria_von_Muster");
  });

  test("strips characters invalid in Windows/macOS/Linux filenames", () => {
    expect(buildApplicantNameSegment('Ann"a', "Mu/ster")).toBe("Anna_Muster");
  });

  test("a null first name falls back to a fixed placeholder, not an empty segment", () => {
    expect(buildApplicantNameSegment(null, "Muster")).toBe("Bewerber_Muster");
  });

  test("a null last name falls back to a fixed placeholder", () => {
    expect(buildApplicantNameSegment("Anna", null)).toBe("Anna_Unbekannt");
  });

  test("a whitespace-only name is treated the same as null", () => {
    expect(buildApplicantNameSegment("   ", "Muster")).toBe("Bewerber_Muster");
  });

  test("a name made entirely of invalid characters falls back to the placeholder", () => {
    expect(buildApplicantNameSegment('"/*', "Muster")).toBe("Bewerber_Muster");
  });
});

describe("formatExportDate", () => {
  test("formats as YYYY-MM-DD in UTC", () => {
    expect(formatExportDate(new Date("2026-08-15T23:30:00Z"))).toBe("2026-08-15");
  });

  test("pads single-digit month and day", () => {
    expect(formatExportDate(new Date("2026-01-05T00:00:00Z"))).toBe("2026-01-05");
  });
});

describe("buildExportZipFilename", () => {
  test("matches the ticket's example exactly", () => {
    expect(buildExportZipFilename("Cedric", "Nguefack", new Date("2026-08-15T12:00:00Z"))).toBe(
      "Cedric_Nguefack_2026-08-15_Export.zip",
    );
  });
});

describe("formatExportTime", () => {
  test("formats as HHmm in UTC, zero-padded", () => {
    expect(formatExportTime(new Date("2026-08-15T09:05:00Z"))).toBe("0905");
  });

  test("pads a midnight UTC instant", () => {
    expect(formatExportTime(new Date("2026-08-15T00:00:00Z"))).toBe("0000");
  });
});

describe("buildBatchExportZipFilename", () => {
  test("matches the ticket's suggested pattern exactly", () => {
    expect(buildBatchExportZipFilename(new Date("2026-08-15T14:30:00Z"))).toBe(
      "PowerPeople_Export_2026-08-15_1430.zip",
    );
  });

  test("two batches generated in different minutes get distinct filenames", () => {
    const first = buildBatchExportZipFilename(new Date("2026-08-15T14:30:00Z"));
    const second = buildBatchExportZipFilename(new Date("2026-08-15T14:31:00Z"));
    expect(first).not.toBe(second);
  });
});
