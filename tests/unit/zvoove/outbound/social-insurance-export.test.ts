import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

import { canonicalSocialSecurityNumber, exportSocialSecurityNumber } from "@/lib/zvoove/outbound/social-insurance-export";
import { zvooveGet, zvoovePut } from "@/lib/zvoove/http-client";
import { zvooveError } from "@/lib/zvoove/errors";

vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGet: vi.fn(), zvoovePut: vi.fn() }));

const mockGet = vi.mocked(zvooveGet);
const mockPut = vi.mocked(zvoovePut);

// Synthetic, checksum-valid test values (same fixtures as
// tests/unit/utils/social-security-number.test.ts) — never real data.
const PP_NUMBER = "65170839J003";
const OTHER_NUMBER = "15070649C103";

const CANDIDATE_PATH = "/temp-staffing-de/v3/candidates/300006125/social-insurance-data";
const EMPLOYEE_READ_PATH = "/temp-staffing-de/v1/employees/400000009/information";
const EMPLOYEE_WRITE_PATH = "/temp-staffing-de/v1/employees/400000009/social-insurance-data";

const KRANKENKASSE_ENTRY = {
  validFrom: "2025-01-01",
  groupId: "SocialSecurityPayerWithoutSpecialCharacteristics",
  socialSecurityGroupDescription: "Sozialversicherungspflichtig",
  year: 2025,
  insuranceProviderId: "12345",
  pensionStatus: "NoPensionApplicationNoPensionPayments",
  multipleEmployment: "NoMultipleEmployments",
};

function candidateData(socialSecurityNumber: string | null, insurances: unknown[] | null) {
  return { success: true as const, data: { socialSecurityNumber, insurances } };
}

function employeeInformation(socialSecurityNumber: string | null, insurances: unknown[] | null) {
  return {
    success: true as const,
    data: {
      remuneration: { hourlyWage: 15 },
      vacation: null,
      qualifications: [],
      socialSecurityData: { socialSecurityNumber, insurances },
    },
  };
}

let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  consoleSpies = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log"), vi.spyOn(console, "info")];
  mockPut.mockResolvedValue({ success: true, data: null });
});

afterEach(() => {
  // Sensitive value must never reach any log line, in any outcome.
  for (const spy of consoleSpies) {
    for (const call of spy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(PP_NUMBER);
    }
    spy.mockRestore();
  }
});

describe("canonicalSocialSecurityNumber", () => {
  test("null / blank -> no target", () => {
    expect(canonicalSocialSecurityNumber(null)).toEqual({ success: true, value: null });
    expect(canonicalSocialSecurityNumber("   ")).toEqual({ success: true, value: null });
  });

  test("normalizes spacing and case", () => {
    expect(canonicalSocialSecurityNumber(" 65 170839 j003 ")).toEqual({ success: true, value: PP_NUMBER });
  });

  test("checksum-invalid value fails closed", () => {
    expect(canonicalSocialSecurityNumber("65170839J004")).toEqual({ success: false });
  });
});

describe("exportSocialSecurityNumber — candidate", () => {
  test("PP value absent -> no Zvoove call at all", async () => {
    const result = await exportSocialSecurityNumber("candidate", "300006125", null);

    expect(result).toEqual({ outcome: "not_applicable" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("Zvoove already holds the same value -> no PUT, even with insurance entries present", async () => {
    mockGet.mockResolvedValue(candidateData("65170839j003", [KRANKENKASSE_ENTRY]));

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "already_current" });
    expect(mockGet).toHaveBeenCalledWith(CANDIDATE_PATH);
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("Zvoove value absent + insurances [] -> PUT with ONLY socialSecurityNumber, then verified", async () => {
    mockGet
      .mockResolvedValueOnce(candidateData(null, []))
      .mockResolvedValueOnce(candidateData(PP_NUMBER, []));

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "updated" });
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledWith(CANDIDATE_PATH, { socialSecurityNumber: PP_NUMBER });
    // `insurances` is never part of the request body — neither [] nor null.
    expect(Object.keys(mockPut.mock.calls[0][1] as object)).toEqual(["socialSecurityNumber"]);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  test("different Zvoove value + insurances [] -> update", async () => {
    mockGet
      .mockResolvedValueOnce(candidateData(OTHER_NUMBER, []))
      .mockResolvedValueOnce(candidateData(PP_NUMBER, []));

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "updated" });
    expect(mockPut).toHaveBeenCalledWith(CANDIDATE_PATH, { socialSecurityNumber: PP_NUMBER });
  });

  test("existing Krankenkasse/insurance entries -> blocked, no PUT (entries are never touched)", async () => {
    mockGet.mockResolvedValue(candidateData(null, [KRANKENKASSE_ENTRY]));

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "failed", errorCode: "zvoove_social_insurance_update_blocked", writeAttempted: false });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("different value + existing entries -> blocked, no PUT", async () => {
    mockGet.mockResolvedValue(candidateData(OTHER_NUMBER, [KRANKENKASSE_ENTRY]));

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toMatchObject({ outcome: "failed", errorCode: "zvoove_social_insurance_update_blocked" });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test.each([
    ["null", { socialSecurityNumber: null, insurances: null }],
    ["absent", { socialSecurityNumber: null }],
  ])("insurances %s (emptiness unproven) -> blocked, no PUT", async (_label, data) => {
    mockGet.mockResolvedValue({ success: true, data });

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toMatchObject({ outcome: "failed", errorCode: "zvoove_social_insurance_update_blocked" });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("GET failure -> zvoove_read_failed, no PUT", async () => {
    mockGet.mockResolvedValue({ success: false, error: zvooveError("server_error", 500) });

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "failed", errorCode: "zvoove_read_failed", writeAttempted: false });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("malformed GET response -> zvoove_read_failed, no PUT", async () => {
    mockGet.mockResolvedValue({ success: true, data: { socialSecurityNumber: 42, insurances: [] } });

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toMatchObject({ outcome: "failed", errorCode: "zvoove_read_failed" });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("PUT failure -> zvoove_write_failed (write attempted), no verification GET", async () => {
    mockGet.mockResolvedValue(candidateData(null, []));
    mockPut.mockResolvedValue({ success: false, error: zvooveError("unexpected_status", 400) });

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "failed", errorCode: "zvoove_write_failed", writeAttempted: true });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("verification GET failure -> zvoove_verification_failed", async () => {
    mockGet
      .mockResolvedValueOnce(candidateData(null, []))
      .mockResolvedValueOnce({ success: false, error: zvooveError("timeout") });

    const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);

    expect(result).toEqual({ outcome: "failed", errorCode: "zvoove_verification_failed", writeAttempted: true });
  });

  test("verification: number not applied -> mismatch", async () => {
    mockGet
      .mockResolvedValueOnce(candidateData(null, []))
      .mockResolvedValueOnce(candidateData(null, []));

    expect(await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER)).toEqual({ outcome: "verification_mismatch" });
  });

  test("verification: insurance list changed after the write -> mismatch, never reported as updated", async () => {
    mockGet
      .mockResolvedValueOnce(candidateData(null, []))
      .mockResolvedValueOnce(candidateData(PP_NUMBER, [KRANKENKASSE_ENTRY]));

    expect(await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER)).toEqual({ outcome: "verification_mismatch" });
  });

  test("repeated export is idempotent: second run after a successful update performs no PUT", async () => {
    mockGet
      .mockResolvedValueOnce(candidateData(null, []))
      .mockResolvedValueOnce(candidateData(PP_NUMBER, []))
      .mockResolvedValueOnce(candidateData(PP_NUMBER, []));

    expect(await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER)).toEqual({ outcome: "updated" });
    expect(await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER)).toEqual({ outcome: "already_current" });
    expect(mockPut).toHaveBeenCalledTimes(1);
  });
});

describe("exportSocialSecurityNumber — employee", () => {
  test("reads socialSecurityData from /information, writes to the employee social-insurance endpoint", async () => {
    mockGet
      .mockResolvedValueOnce(employeeInformation(null, []))
      .mockResolvedValueOnce(employeeInformation(PP_NUMBER, []));

    const result = await exportSocialSecurityNumber("employee", "400000009", PP_NUMBER);

    expect(result).toEqual({ outcome: "updated" });
    expect(mockGet).toHaveBeenNthCalledWith(1, EMPLOYEE_READ_PATH);
    expect(mockGet).toHaveBeenNthCalledWith(2, EMPLOYEE_READ_PATH);
    expect(mockPut).toHaveBeenCalledWith(EMPLOYEE_WRITE_PATH, { socialSecurityNumber: PP_NUMBER });
  });

  test("same value -> no PUT", async () => {
    mockGet.mockResolvedValue(employeeInformation(PP_NUMBER, [KRANKENKASSE_ENTRY]));

    expect(await exportSocialSecurityNumber("employee", "400000009", PP_NUMBER)).toEqual({ outcome: "already_current" });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("existing Krankenkasse entry -> blocked, no PUT (no employee round-trip either)", async () => {
    mockGet.mockResolvedValue(employeeInformation(OTHER_NUMBER, [KRANKENKASSE_ENTRY]));

    const result = await exportSocialSecurityNumber("employee", "400000009", PP_NUMBER);

    expect(result).toMatchObject({ outcome: "failed", errorCode: "zvoove_social_insurance_update_blocked" });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("socialSecurityData missing from /information -> read failed, no PUT", async () => {
    mockGet.mockResolvedValue({ success: true, data: { remuneration: null } });

    const result = await exportSocialSecurityNumber("employee", "400000009", PP_NUMBER);

    expect(result).toMatchObject({ outcome: "failed", errorCode: "zvoove_read_failed" });
    expect(mockPut).not.toHaveBeenCalled();
  });
});

describe("exportSocialSecurityNumber — sensitive value", () => {
  test("never appears in a result, and never in a request path", async () => {
    const scenarios: Array<() => void> = [
      () => mockGet.mockResolvedValue({ success: false, error: zvooveError("server_error", 500) }),
      () => mockGet.mockResolvedValue(candidateData(null, [KRANKENKASSE_ENTRY])),
      () => {
        mockGet.mockResolvedValue(candidateData(null, []));
        mockPut.mockResolvedValue({ success: false, error: zvooveError("unexpected_status", 400) });
      },
      () => mockGet.mockResolvedValueOnce(candidateData(null, [])).mockResolvedValueOnce(candidateData(OTHER_NUMBER, [])),
    ];

    for (const arrange of scenarios) {
      vi.clearAllMocks();
      mockPut.mockResolvedValue({ success: true, data: null });
      arrange();
      const result = await exportSocialSecurityNumber("candidate", "300006125", PP_NUMBER);
      expect(JSON.stringify(result)).not.toContain(PP_NUMBER);
      for (const call of [...mockGet.mock.calls, ...mockPut.mock.calls]) {
        expect(call[0]).not.toContain(PP_NUMBER);
      }
    }
  });
});
