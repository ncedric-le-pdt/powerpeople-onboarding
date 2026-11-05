import { afterEach, describe, expect, test, vi } from "vitest";
import {
  EMPLOYEE_ORDINARY_FILE_APPROVED,
  PE_KONTAKT_CREATE_VERIFIED,
  PE_KONTAKT_UPLOAD_VERIFIED,
  RECEIPT_DOCUMENT_ROUTE,
  describeReceiptGate,
  isReceiptTestModeActive,
  isReceiptWriteAllowed,
  parseReceiptResourceAllowlist,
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

const NONE = { upload: false, create: false, employee: false };
const UPLOAD_ONLY = { upload: true, create: false, employee: false };
const UPLOAD_AND_CREATE = { upload: true, create: true, employee: false };

describe("what is verified", () => {
  test("no candidate PE operation is verified in this tenant yet: upload into an existing PE Kontakt, create", () => {
    expect(PE_KONTAKT_UPLOAD_VERIFIED).toBe(false);
    expect(PE_KONTAKT_CREATE_VERIFIED).toBe(false);
    expect(isReceiptKontaktCreationAllowed()).toBe(false);
  });

  test("the employee side is approved as an ordinary file only, and nothing else about it changed", () => {
    expect(EMPLOYEE_ORDINARY_FILE_APPROVED).toBe(true);
  });
});

describe("the two switches", () => {
  test.each(["candidate", "employee", null] as const)("disabled for %s without the environment switch, whatever the evidence", (type) => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(isReceiptExportEnabled(type, { upload: true, create: true, employee: true })).toBe(false);
  });

  test.each(["candidate", "employee", null] as const)("the environment switch alone cannot enable it for %s without evidence", (type) => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptExportEnabled(type, NONE)).toBe(false);
  });

  test("with the environment switch off, nothing opens with the committed evidence either", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    for (const type of ["candidate", "employee", null] as const) expect(isReceiptExportEnabled(type)).toBe(false);
  });

  test("with the committed evidence and the environment switch on, only employees would open; candidates stay closed", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptExportEnabled("candidate")).toBe(false);
    expect(isReceiptExportEnabled("employee")).toBe(true);
    expect(isReceiptExportEnabled(null)).toBe(false);
  });

  test("candidate: opens with upload evidence plus the environment switch; employee needs its own decision", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptExportEnabled("candidate", UPLOAD_ONLY)).toBe(true);
    expect(isReceiptExportEnabled("employee", UPLOAD_AND_CREATE)).toBe(false);
    expect(isReceiptExportEnabled("employee", { ...UPLOAD_AND_CREATE, employee: true })).toBe(true);
    expect(isReceiptExportEnabled(null, { upload: true, create: true, employee: true })).toBe(false);
  });

  test("only the exact value 'true' counts", () => {
    for (const value of ["1", "TRUE", "yes", " true"]) {
      vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", value);
      expect(isReceiptExportEnabled("candidate", UPLOAD_AND_CREATE)).toBe(false);
    }
  });
});

describe("describeReceiptGate — the reason shown to Office", () => {
  test("committed state, environment switch on: candidates not activated, employees open, unknown target", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(describeReceiptGate("candidate")).toBe("not_activated");
    expect(describeReceiptGate("employee")).toBe("open");
    expect(describeReceiptGate(null)).toBe("unknown_target");
  });

  test("committed state, environment switch off: nothing is open", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(describeReceiptGate("candidate")).toBe("not_activated");
    expect(describeReceiptGate("employee")).toBe("not_activated");
  });

  test("candidate with upload evidence but no create evidence is existing_kontakt_only; with both it is open", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(describeReceiptGate("candidate", UPLOAD_ONLY)).toBe("existing_kontakt_only");
    expect(describeReceiptGate("candidate", UPLOAD_AND_CREATE)).toBe("open");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(describeReceiptGate("candidate", UPLOAD_AND_CREATE)).toBe("not_activated");
  });

  test("an employee target without the approval stays blocked on its missing destination whatever the environment says", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(describeReceiptGate("employee", NONE)).toBe("employee_destination_missing");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(describeReceiptGate("employee", NONE)).toBe("employee_destination_missing");
  });

  test("never opens by itself: open only if isReceiptExportEnabled is true", () => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    for (const evidence of [NONE, UPLOAD_ONLY, UPLOAD_AND_CREATE]) {
      for (const type of ["candidate", "employee"] as const) {
        const verdict = describeReceiptGate(type, evidence);
        expect(verdict === "open" || verdict === "existing_kontakt_only").toBe(isReceiptExportEnabled(type, evidence));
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

describe("test-mode allowlist", () => {
  const ON = { upload: true, create: true, employee: true };
  const setup = (mode: string | undefined, list: string | undefined) => {
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    if (mode !== undefined) vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_TEST_MODE", mode);
    if (list !== undefined) vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS", list);
  };

  test.each([
    [undefined, undefined, false],
    ["", undefined, false],
    ["false", undefined, false],
    ["true", undefined, true],
    ["TRUE", undefined, true],
    [" ", undefined, true],
    ["1", undefined, true],
    [undefined, "400000009", true],
  ])("mode %j with list %j: restricted = %s", (mode, list, restricted) => {
    setup(mode, list);
    expect(isReceiptTestModeActive()).toBe(restricted);
  });

  test.each([
    [undefined, null],
    ["", null],
    ["  ", null],
    ["400000009", ["400000009"]],
    [" 400000009 , 400000010 ", ["400000009", "400000010"]],
    ["400000009,", null],
    [",400000009", null],
    ["400000009,,400000010", null],
    ["abc", null],
    ["400000009;400000010", null],
    ["-1", null],
    ["0", null],
    ["4000.5", null],
    ["1234567890123456", null],
    ["400000009,10001234x", null],
  ])("parses %j", (raw, expected) => {
    const parsed = parseReceiptResourceAllowlist(raw);
    expect(parsed === null ? null : [...parsed]).toEqual(expected);
  });

  test("only an exact listed employee id passes; everything else fails closed", () => {
    setup("true", "400000009,400000010");
    expect(isReceiptWriteAllowed("employee", "400000009", ON)).toBe(true);
    expect(isReceiptWriteAllowed("employee", "400000010", ON)).toBe(true);
    expect(isReceiptWriteAllowed("employee", "40000000", ON)).toBe(false);
    expect(isReceiptWriteAllowed("employee", "4000000090", ON)).toBe(false);
    expect(isReceiptWriteAllowed("employee", "0400000009", ON)).toBe(false);
    expect(isReceiptWriteAllowed("employee", "", ON)).toBe(false);
    expect(isReceiptWriteAllowed("candidate", "400000009", ON)).toBe(false);
  });

  test.each([undefined, "", "abc", "400000009,"])("list %j blocks every receipt in test mode", (list) => {
    setup("true", list);
    expect(isReceiptWriteAllowed("employee", "400000009", ON)).toBe(false);
    expect(isReceiptWriteAllowed("candidate", "400000009", ON)).toBe(false);
  });

  test("never widens: the global gate and the evidence still decide first", () => {
    setup("true", "400000009");
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "");
    expect(isReceiptWriteAllowed("employee", "400000009", ON)).toBe(false);
    vi.stubEnv("ZVOOVE_RECEIPT_EXPORT_ENABLED", "true");
    expect(isReceiptWriteAllowed("employee", "400000009", { ...ON, employee: false })).toBe(false);
  });

  test("outside test mode the allowlist is not consulted", () => {
    setup(undefined, undefined);
    expect(isReceiptWriteAllowed("employee", "400000777", ON)).toBe(true);
    expect(isReceiptWriteAllowed("candidate", "1", { ...ON })).toBe(true);
  });

  test("the Office verdict in test mode: employees 'test_mode', candidates stay not activated", () => {
    setup("true", "400000009");
    expect(describeReceiptGate("employee")).toBe("test_mode");
    expect(describeReceiptGate("candidate")).toBe("not_activated");
  });
});
