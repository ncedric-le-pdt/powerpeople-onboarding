import { describe, expect, test } from "vitest";
import {
  APPLICANT_STATUS_LABELS,
  CURRENT_STATUS_LABELS,
  CURRENT_STATUS_UNSPECIFIED_LABEL,
  formatApplicantName,
  formatApplicantStatusLabel,
  formatCurrentStatusLabel,
  formatGermanDate,
  formatGermanDateTime,
  formatProgress,
} from "@/lib/office/applicant-labels";
import type {
  OfficeApplicantCurrentStatus,
  OfficeApplicantStatus,
} from "@/lib/office/applicants-list-service";

describe("formatApplicantStatusLabel", () => {
  test.each(Object.entries(APPLICANT_STATUS_LABELS))("%s → %s", (status, label) => {
    expect(formatApplicantStatusLabel(status as OfficeApplicantStatus)).toBe(label);
  });
});

describe("formatCurrentStatusLabel", () => {
  test.each(Object.entries(CURRENT_STATUS_LABELS))("%s → %s", (currentStatus, label) => {
    expect(formatCurrentStatusLabel(currentStatus as OfficeApplicantCurrentStatus)).toBe(label);
  });

  test("null falls back to the unspecified label, not an empty string or crash", () => {
    expect(formatCurrentStatusLabel(null)).toBe(CURRENT_STATUS_UNSPECIFIED_LABEL);
  });
});

describe("formatApplicantName", () => {
  test("joins first and last name with a space", () => {
    expect(formatApplicantName("Anna", "Muster")).toBe("Anna Muster");
  });

  test("first name only", () => {
    expect(formatApplicantName("Anna", null)).toBe("Anna");
  });

  test("last name only", () => {
    expect(formatApplicantName(null, "Muster")).toBe("Muster");
  });

  test("both null falls back to an em dash", () => {
    expect(formatApplicantName(null, null)).toBe("–");
  });

  test("whitespace-only names are treated as absent", () => {
    expect(formatApplicantName("  ", "   ")).toBe("–");
  });
});

describe("formatGermanDateTime", () => {
  test("formats an ISO timestamp in German day.month.year, hour:minute", () => {
    expect(formatGermanDateTime("2026-08-01T14:30:00Z")).toBe("01.08.2026, 16:30");
  });

  test("null (never active) falls back to an em dash", () => {
    expect(formatGermanDateTime(null)).toBe("–");
  });

  test("an unparseable value falls back to an em dash rather than throwing", () => {
    expect(formatGermanDateTime("not-a-date")).toBe("–");
  });
});

describe("formatGermanDate", () => {
  test("formats an ISO timestamp as a German date", () => {
    expect(formatGermanDate("2026-07-01T00:00:00Z")).toBe("01.07.2026");
  });

  test("an unparseable value falls back to an em dash rather than throwing", () => {
    expect(formatGermanDate("not-a-date")).toBe("–");
  });
});

describe("formatProgress", () => {
  test("renders percentage and step compactly", () => {
    expect(formatProgress(40, 3)).toBe("40 % · Schritt 3");
  });

  test("renders zero progress without special-casing", () => {
    expect(formatProgress(0, 1)).toBe("0 % · Schritt 1");
  });
});
