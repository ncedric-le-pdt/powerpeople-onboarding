import { describe, expect, test, vi } from "vitest";
import {
  buildApplicantNameSegment,
  buildExportZipFilename,
  buildPersonalfragebogenFilename,
  formatExportDate,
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

describe("buildPersonalfragebogenFilename", () => {
  test("matches the ticket's example exactly", () => {
    expect(buildPersonalfragebogenFilename("Cedric", "Nguefack")).toBe("Cedric_Nguefack_Personalfragebogen.pdf");
  });
});
