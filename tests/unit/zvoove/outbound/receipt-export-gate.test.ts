import { afterEach, describe, expect, test, vi } from "vitest";
import {
  PE_EMPLOYEE_HANDLING_VERIFIED,
  PE_KONTAKT_CREATE_VERIFIED,
  PE_KONTAKT_TYPE_OBSERVED,
  RECEIPT_DOCUMENT_ROUTE,
  describeReceiptGate,
  isReceiptExportEnabled,
  isReceiptKontaktCreationAllowed,
} from "@/lib/zvoove/outbound/receipt-export-gate";
import {
  CANDIDATE_DOCUMENT_ROUTE,
  RECEIPT_KONTAKT_TYPE,
  candidateKontaktTypeFor,
  employeeDocumentRouteFor,
} from "@/lib/zvoove/outbound/document-routing";

afterEach(() => vi.unstubAllEnvs());

describe("what is observed versus verified", () => {
  test("the PE Kontakt type is observed in the tenant; creating one and the employee destination are not verified", () => {
    expect(PE_KONTAKT_TYPE_OBSERVED).toBe(true);
    expect(PE_KONTAKT_CREATE_VERIFIED).toBe(false);
    expect(PE_EMPLOYEE_HANDLING_VERIFIED).toBe(false);
  });

  test("creating a new PE Kontakt is not allowed until it is verified", () => {
    expect(isReceiptKontaktCreationAllowed()).toBe(false);
  });
});

describe("the two switches", () => {
  test.each(["candidate", "employee", null] as const)("disabled for %s without the environment switch", (type) => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(isReceiptExportEnabled(type)).toBe(false);
  });

  test("candidate: opens only with the environment switch on top of the observed type", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptExportEnabled("candidate")).toBe(true);
  });

  test.each(["employee", null] as const)("the environment switch alone cannot enable it for %s", (type) => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptExportEnabled(type)).toBe(false);
  });

  test("only the exact value 'true' counts", () => {
    for (const value of ["1", "TRUE", "yes", " true"]) {
      vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", value);
      expect(isReceiptExportEnabled("candidate")).toBe(false);
    }
  });
});

describe("describeReceiptGate — the reason shown to Office", () => {
  test("candidate: not activated without the switch, open with it; employee stays blocked; unknown target", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(describeReceiptGate("candidate")).toBe("not_activated");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(describeReceiptGate("candidate")).toBe("open");
    expect(describeReceiptGate("employee")).toBe("employee_destination_missing");
    expect(describeReceiptGate(null)).toBe("unknown_target");
  });

  test("an employee target stays blocked on its missing destination whatever the environment says", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(describeReceiptGate("employee")).toBe("employee_destination_missing");
  });

  test("never opens by itself: open only if isReceiptExportEnabled is true", () => {
    for (const type of ["candidate", "employee"] as const) {
      expect(describeReceiptGate(type) === "open").toBe(isReceiptExportEnabled(type));
    }
  });
});

describe("existing document mappings are untouched", () => {
  test("AE / IS / GB are exactly the business-confirmed table and PE is not part of it", () => {
    expect(CANDIDATE_DOCUMENT_ROUTE).toEqual({
      residence_permit: "AE",
      work_permit: "AE",
      university_enrollment_certificate: "IS",
      school_certificate: "IS",
      infection_protection_instruction: "GB",
    });
    expect(Object.values(CANDIDATE_DOCUMENT_ROUTE)).not.toContain("PE");
  });

  test("the receipt is not an applicant document type: it has no route and can never leak into the uploaded-document rules", () => {
    expect(candidateKontaktTypeFor("submission_receipt")).toBeNull();
    expect(candidateKontaktTypeFor("einreichungsnachweis")).toBeNull();
    expect(employeeDocumentRouteFor("residence_permit")).toBe("residence_permit");
  });

  test("the intended classification is PE for type and topic", () => {
    expect(RECEIPT_KONTAKT_TYPE).toBe("PE");
    expect(RECEIPT_DOCUMENT_ROUTE).toBe("PE");
  });
});
