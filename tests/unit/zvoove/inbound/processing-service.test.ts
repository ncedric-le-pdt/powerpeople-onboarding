import { describe, expect, test, vi } from "vitest";
import { processZvooveInboundCandidate, runZvooveInboundProcessingPass } from "@/lib/zvoove/inbound/processing-service";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
const fromMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, from: fromMock }),
}));

const getZvooveCandidateMock = vi.fn();
vi.mock("@/lib/zvoove/candidate-service", () => ({
  getZvooveCandidate: (...args: unknown[]) => getZvooveCandidateMock(...args),
}));

const resolvePersonalnummerMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/personalnummer-resolver", () => ({
  resolvePersonalnummer: (...args: unknown[]) => resolvePersonalnummerMock(...args),
}));

const generatePlaceholderHashMock = vi.fn(() => "placeholder-hash-value");
vi.mock("@/lib/zvoove/inbound/resume-token-placeholder", () => ({
  generateResumeTokenPlaceholderHash: () => generatePlaceholderHashMock(),
}));

function branchLookup(result: { data: unknown; error: unknown }) {
  return { select: () => ({ eq: () => Promise.resolve(result) }) };
}

const CLAIMED_ROW = { id: "row-1", zvoove_resource_id: "100007136", claim_token: "token-a" };

const VALID_CANDIDATE = {
  id: 100007136,
  officeId: 100,
  firstName: "Jasin",
  lastName: "Testperson",
  email: "jasin@example.invalid",
  address: { phone1: "0151-1234567" },
};

describe("processZvooveInboundCandidate", () => {
  test("returns not_claimable when claim finds no row", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "not_claimable" });
    expect(getZvooveCandidateMock).not.toHaveBeenCalled();
  });

  test("returns not_claimable when the claim RPC itself errors", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "not_claimable" });
  });

  test("a candidate detail GET failure finalizes as processing_failed with the transport error code", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [{}], error: null }); // finalize
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "processing_failed", errorCode: "not_found" });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({
      p_id: "row-1",
      p_claim_token: "token-a",
      p_status: "processing_failed",
      p_error_code: "not_found",
    });
  });

  test("an unmapped office finalizes as office_unmapped — before validation/resolution are ever attempted", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({
      success: true,
      candidate: { ...VALID_CANDIDATE, officeId: 999 },
    });
    fromMock.mockReturnValueOnce(branchLookup({ data: [], error: null }));

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "office_unmapped", officeId: 999 });
    expect(resolvePersonalnummerMock).not.toHaveBeenCalled();
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "office_unmapped", p_zvoove_office_id: 999 });
  });

  test.each([
    ["missing email", { email: null }],
    ["invalid email", { email: "not-an-email" }],
    ["missing phone1", { address: { phone1: null } }],
    ["missing address entirely", { address: undefined }],
    ["blank first name", { firstName: "" }],
    ["blank last name", { lastName: "" }],
  ])("%s finalizes as candidate_data_incomplete — no resolver call, no import attempt", async (_label, overrides) => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({
      success: true,
      candidate: { ...VALID_CANDIDATE, ...overrides },
    });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "candidate_data_incomplete", officeId: 100 });
    expect(resolvePersonalnummerMock).not.toHaveBeenCalled();
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    expect(importCall).toBeUndefined();
  });

  test("valid candidate data, unresolved Personalnummer, finalizes as personalnummer_unresolved — never invents one", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: false });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "personalnummer_unresolved", officeId: 100 });
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    expect(importCall).toBeUndefined();
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "personalnummer_unresolved", p_zvoove_office_id: 100, p_error_code: null });
  });

  test("CASE A: resolver returns personalnummer equal to the resource id string — imports successfully", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-a" }], error: null }); // import
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "imported", applicantId: "applicant-a" });
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    expect(importCall?.[1]).toMatchObject({
      p_inbound_candidate_id: "row-1",
      p_claim_token: "token-a",
      p_personalnummer: "100007136",
      p_zvoove_resource_id: "100007136",
      p_zvoove_office_id: 100,
      p_first_name: "Jasin",
      p_last_name: "Testperson",
      p_email: "jasin@example.invalid",
      p_phone: "0151-1234567",
      p_resume_token_hash: "placeholder-hash-value",
    });
  });

  test("CASE B: resolver returns a personalnummer completely different from the resource id — imports identically, same call shape as Case A", async () => {
    const caseBRow = { id: "row-2", zvoove_resource_id: "55555", claim_token: "token-b" };
    const caseBCandidate = { ...VALID_CANDIDATE, id: 55555 };
    rpcMock
      .mockResolvedValueOnce({ data: [caseBRow], error: null })
      .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-b" }], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: caseBCandidate });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "PN-987654" });

    const result = await processZvooveInboundCandidate("row-2");

    expect(result).toEqual({ outcome: "imported", applicantId: "applicant-b" });
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    const caseBArgs = importCall?.[1] as Record<string, unknown>;
    expect(caseBArgs).toMatchObject({
      p_personalnummer: "PN-987654", // never equal to p_zvoove_resource_id
      p_zvoove_resource_id: "55555",
    });

    // Confirms the pipeline is identity-agnostic: the argument *shape*
    // (the set of keys passed to the RPC) is identical to Case A's —
    // only the resolved personalnummer/resource-id values differ,
    // never the structure of how the call is made.
    const caseAArgKeys = [
      "p_inbound_candidate_id", "p_claim_token", "p_personalnummer", "p_zvoove_resource_id",
      "p_zvoove_office_id", "p_first_name", "p_last_name", "p_email", "p_phone", "p_resume_token_hash",
    ].sort();
    expect(Object.keys(caseBArgs).sort()).toEqual(caseAArgKeys);
  });

  test("a recognized identity conflict (P0003) finalizes as identity_conflict", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0003", message: "an applicant with this email already exists" } })
      .mockResolvedValueOnce({ data: [{}], error: null }); // finalize
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "identity_conflict", officeId: 100 });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "identity_conflict", p_error_code: "identity_conflict" });
  });

  test("an unexpected import failure (not P0002/P0003) finalizes as import_failed, retryable", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0005", message: "unexpected unique constraint violation" } })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "import_failed", officeId: 100, errorCode: "P0005" });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "import_failed", p_error_code: "P0005" });
  });

  test("a superseded claim (P0002) at import time is reported as claim_lost — no finalize call attempted", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0002", message: "claim not found or already finalized" } });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "claim_lost" });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall).toBeUndefined();
  });

  test("a finalize that itself fails with a token-mismatch reports claim_lost, never crashing", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0002", message: "claim not found or already finalized" } });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "claim_lost" });
  });

  test("only one candidate detail GET is ever made per attempt — no redundant second fetch before import", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-c" }], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    await processZvooveInboundCandidate("row-1");

    expect(getZvooveCandidateMock).toHaveBeenCalledTimes(1);
  });

  test("no log call ever contains applicant PII (email/name/phone) on any outcome", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0005", message: "unexpected" } })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    await processZvooveInboundCandidate("row-1");

    for (const call of consoleErrorSpy.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain("Jasin");
      expect(serialized).not.toContain("Testperson");
      expect(serialized).not.toContain("jasin@example.invalid");
      expect(serialized).not.toContain("0151-1234567");
      expect(serialized).not.toContain("100007136"); // resource id treated as sensitive too
    }
    consoleErrorSpy.mockRestore();
  });
});

describe("runZvooveInboundProcessingPass", () => {
  test("one candidate throwing does not stop the batch — every outcome is tallied", async () => {
    fromMock.mockReturnValueOnce({
      select: () => ({
        in: () => ({
          limit: () => Promise.resolve({ data: [{ id: "a" }, { id: "b" }], error: null }),
        }),
      }),
    });

    // First candidate ("a"): claim throws.
    rpcMock.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    // Second candidate ("b"): claim finds nothing claimable.
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const summary = await runZvooveInboundProcessingPass(20);

    expect(summary.attempted).toBe(2);
    expect(summary.outcomes.unexpected_error).toBe(1);
    expect(summary.outcomes.not_claimable).toBe(1);
  });

  test("lists discovered/processing_failed/import_failed candidates, honoring the limit", async () => {
    const inMock = vi.fn(() => ({ limit: vi.fn(() => Promise.resolve({ data: [], error: null })) }));
    fromMock.mockReturnValueOnce({ select: () => ({ in: inMock }) });

    await runZvooveInboundProcessingPass(5);

    expect(inMock).toHaveBeenCalledWith("status", ["discovered", "processing_failed", "import_failed"]);
  });

  test("a list-query failure returns an empty summary rather than throwing", async () => {
    fromMock.mockReturnValueOnce({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: null, error: { code: "UNKNOWN" } }) }) }),
    });

    const summary = await runZvooveInboundProcessingPass();

    expect(summary).toEqual({ attempted: 0, outcomes: {} });
  });
});
