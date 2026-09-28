import { describe, expect, test } from "vitest";
import { CANDIDATE_DOCUMENT_ROUTE, candidateKontaktTypeFor, employeeDocumentRouteFor } from "@/lib/zvoove/outbound/document-routing";

describe("candidateKontaktTypeFor — active candidate routing", () => {
  test.each([
    ["residence_permit", "AE"],
    ["work_permit", "AE"],
    ["university_enrollment_certificate", "IS"],
    ["school_certificate", "IS"],
    ["infection_protection_instruction", "GB"],
  ] as const)("%s -> %s", (documentType, expected) => {
    expect(candidateKontaktTypeFor(documentType)).toBe(expected);
  });

  test("an unmapped document type (e.g. an obsolete type, or SB's own absence of a PP counterpart) returns null, never a guess", () => {
    expect(candidateKontaktTypeFor("driver_license")).toBeNull();
    expect(candidateKontaktTypeFor("curriculum_vitae")).toBeNull();
    expect(candidateKontaktTypeFor("unknown_future_type")).toBeNull();
  });
});

describe("Ticket P1 — identity_document is retired and has no Zvoove route", () => {
  test("candidateKontaktTypeFor returns null for identity_document (no PA, no temporary AE override)", () => {
    expect(candidateKontaktTypeFor("identity_document")).toBeNull();
  });

  test("the canonical table no longer contains identity_document or any PA route", () => {
    expect(Object.keys(CANDIDATE_DOCUMENT_ROUTE)).not.toContain("identity_document");
    expect(Object.values(CANDIDATE_DOCUMENT_ROUTE)).not.toContain("PA");
  });
});

describe("employeeDocumentRouteFor", () => {
  test("returns the PP document_type itself — employees have no Kontakt bucket to route through (retired types are dropped earlier, by document-eligibility.ts)", () => {
    expect(employeeDocumentRouteFor("residence_permit")).toBe("residence_permit");
  });
});
