import { describe, expect, test } from "vitest";
import { CANDIDATE_DOCUMENT_ROUTE, candidateKontaktTypeFor, employeeDocumentRouteFor } from "@/lib/zvoove/outbound/document-routing";

describe("CANDIDATE_DOCUMENT_ROUTE — Ticket T11.4 canonical mapping is untouched by the temporary override", () => {
  test("identity_document's canonical/intended mapping remains PA", () => {
    expect(CANDIDATE_DOCUMENT_ROUTE.identity_document).toBe("PA");
  });
});

describe("candidateKontaktTypeFor — Ticket T11.4 active routing (PA Kontakt-create temporarily overridden to AE)", () => {
  test.each([
    ["identity_document", "AE"], // TEMPORARY override — canonical is PA, see CANDIDATE_DOCUMENT_ROUTE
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

  test("Ticket T11.4 — no candidate document type currently resolves to PA while the override is active", () => {
    const allRoutedTypes = [
      "identity_document",
      "residence_permit",
      "work_permit",
      "university_enrollment_certificate",
      "school_certificate",
      "infection_protection_instruction",
    ] as const;
    for (const documentType of allRoutedTypes) {
      expect(candidateKontaktTypeFor(documentType)).not.toBe("PA");
    }
  });
});

describe("employeeDocumentRouteFor — Ticket T11.4: unaffected by the candidate-only temporary override", () => {
  test("returns the PP document_type itself — employees have no Kontakt bucket to route through", () => {
    expect(employeeDocumentRouteFor("identity_document")).toBe("identity_document");
    expect(employeeDocumentRouteFor("residence_permit")).toBe("residence_permit");
  });
});
