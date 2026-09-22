import { describe, expect, test } from "vitest";
import { candidateKontaktTypeFor, employeeDocumentRouteFor } from "@/lib/zvoove/outbound/document-routing";

describe("candidateKontaktTypeFor — Ticket T11 final routing table", () => {
  test.each([
    ["identity_document", "PA"],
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

describe("employeeDocumentRouteFor", () => {
  test("returns the PP document_type itself — employees have no Kontakt bucket to route through", () => {
    expect(employeeDocumentRouteFor("identity_document")).toBe("identity_document");
    expect(employeeDocumentRouteFor("residence_permit")).toBe("residence_permit");
  });
});
