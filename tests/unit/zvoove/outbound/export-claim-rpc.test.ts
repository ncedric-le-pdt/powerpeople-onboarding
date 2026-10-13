import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

import { acquireExportClaim } from "@/lib/zvoove/outbound/export-claim-rpc";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";

beforeEach(() => {
  rpcMock.mockReset();
});

describe("acquireExportClaim — scope", () => {
  test("defaults to the full scope", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(rpcMock).toHaveBeenCalledWith("zvoove_export_acquire_claim", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
      p_office_user_id: OFFICE_USER_ID,
      p_scope: "full",
    });
  });

  test("passes documents_only through to the RPC", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID, "documents_only");

    expect(rpcMock).toHaveBeenCalledWith("zvoove_export_acquire_claim", expect.objectContaining({ p_scope: "documents_only" }));
  });
});

describe("acquireExportClaim — P0002 neutralization", () => {
  test("P0002 maps to the neutral export_not_available, never the over-specific applicant_not_found", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({ outcome: "denied", errorCode: "export_not_available" });
  });

  test("P0003 still maps to applicant_not_exportable, unaffected by the P0002 fix", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003" } });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({ outcome: "denied", errorCode: "applicant_not_exportable" });
  });

  test("P0006 no longer has a meaning (the required-document gate was removed) and falls into unexpected_error", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0006" } });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({ outcome: "denied", errorCode: "unexpected_error" });
  });

  test("any other RPC error maps to unexpected_error, not a business rejection code", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0005" } });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({ outcome: "denied", errorCode: "unexpected_error" });
  });

  test("no row returned (concurrent claim already held) yields concurrent_export, not a denial", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({ outcome: "concurrent_export" });
  });

  test("a successful acquire returns the full claim, unaffected by the P0002 fix", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          export_claim_token: "token-1",
          export_attempt_id: "attempt-1",
          applicant_id: APPLICANT_ID,
          personalnummer: "300006125",
          resource_type: "candidate",
          zvoove_resource_id: "300006125",
          zvoove_office_id: 100,
          branch: "Mannheim",
          personalnummer_source: "external_payroll_employee_number",
        },
      ],
      error: null,
    });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({
      outcome: "acquired",
      claim: {
        claimToken: "token-1",
        attemptId: "attempt-1",
        applicantId: APPLICANT_ID,
        personalnummer: "300006125",
        resourceType: "candidate",
        zvooveResourceId: "300006125",
        zvooveOfficeId: 100,
        branch: "Mannheim",
        personalnummerSource: "external_payroll_employee_number",
        acquiredAtMs: expect.any(Number),
      },
    });
  });

  test("the claim carries the local acquisition time, used to keep long phases inside the 5 minute claim lifetime", async () => {
    const before = Date.now();
    rpcMock.mockResolvedValue({
      data: [
        {
          export_claim_token: "token-1",
          export_attempt_id: "attempt-1",
          applicant_id: APPLICANT_ID,
          personalnummer: "300006125",
          resource_type: "candidate",
          zvoove_resource_id: "300006125",
          zvoove_office_id: 100,
          branch: "Mannheim",
          personalnummer_source: "external_payroll_employee_number",
        },
      ],
      error: null,
    });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result.outcome === "acquired" && result.claim.acquiredAtMs).toBeGreaterThanOrEqual(before);
  });
});

describe("acquireExportClaim — personalnummer_source provenance (Ticket 1)", () => {
  function rowWith(personalnummerSource: string) {
    return {
      export_claim_token: "token-1",
      export_attempt_id: "attempt-1",
      applicant_id: APPLICANT_ID,
      personalnummer: "100007158",
      resource_type: "candidate",
      zvoove_resource_id: "100007158",
      zvoove_office_id: 100,
      branch: "Mannheim",
      personalnummer_source: personalnummerSource,
    };
  }

  test("candidate_id provenance is passed through unchanged", async () => {
    rpcMock.mockResolvedValue({ data: [rowWith("candidate_id")], error: null });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toMatchObject({ outcome: "acquired", claim: { personalnummerSource: "candidate_id" } });
  });

  test("an unrecognized personalnummer_source value fails closed rather than being trusted", async () => {
    rpcMock.mockResolvedValue({ data: [rowWith("something_unexpected")], error: null });

    const result = await acquireExportClaim(APPLICANT_ID, "Mannheim", OFFICE_USER_ID);

    expect(result).toEqual({ outcome: "denied", errorCode: "unexpected_error" });
  });
});
