import { afterEach, describe, expect, test, vi } from "vitest";
import { RECEIPT_DOCUMENT_ROUTE, describeReceiptGate, isReceiptExportEnabled } from "@/lib/zvoove/outbound/receipt-export-gate";
import {
  CANDIDATE_DOCUMENT_ROUTE,
  RECEIPT_KONTAKT_TYPE,
  candidateKontaktTypeFor,
  employeeDocumentRouteFor,
} from "@/lib/zvoove/outbound/document-routing";

afterEach(() => vi.unstubAllEnvs());

describe("the single operations switch", () => {
  test.each(["candidate", "employee", null] as const)("nothing is sent for %s while the variable is unset or empty", (type) => {
    expect(isReceiptExportEnabled(type)).toBe(false);
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(isReceiptExportEnabled(type)).toBe(false);
  });

  test("only the exact value 'true' counts", () => {
    for (const value of ["1", "TRUE", "yes", " true", "false"]) {
      vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", value);
      expect(isReceiptExportEnabled("candidate")).toBe(false);
      expect(isReceiptExportEnabled("employee")).toBe(false);
    }
  });

  test("with the switch on, candidates and converted (employee-resolved) applicants are both exported to the PE Kontakt; an unknown target never is", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptExportEnabled("candidate")).toBe(true);
    expect(isReceiptExportEnabled("employee")).toBe(true);
    expect(isReceiptExportEnabled(null)).toBe(false);
  });
});

describe("describeReceiptGate — the reason shown to Office", () => {
  test("not activated while the switch is off, open when it is on, unknown target without a zvoove record", () => {
    expect(describeReceiptGate("candidate")).toBe("not_activated");
    expect(describeReceiptGate("employee")).toBe("not_activated");
    expect(describeReceiptGate(null)).toBe("unknown_target");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(describeReceiptGate("candidate")).toBe("open");
    expect(describeReceiptGate("employee")).toBe("open");
    expect(describeReceiptGate(null)).toBe("unknown_target");
  });

  test("never opens by itself: open only if isReceiptExportEnabled is true", () => {
    for (const env of ["", "true"]) {
      vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", env);
      for (const type of ["candidate", "employee"] as const) {
        expect(describeReceiptGate(type) === "open").toBe(isReceiptExportEnabled(type));
      }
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
