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
const resolvePersonalnummerFromCandidateIdMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/personalnummer-resolver", () => ({
  resolvePersonalnummer: (...args: unknown[]) => resolvePersonalnummerMock(...args),
  resolvePersonalnummerFromCandidateId: (...args: unknown[]) => resolvePersonalnummerFromCandidateIdMock(...args),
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

// Every test that reaches a successful candidate-detail GET must queue
// this as the RPC call immediately after claim — Ticket T8B Part 1
// added a single, unconditional reset-streak call right after a
// successful GET, before any downstream branch (office mapping,
// validation, Personalnummer resolution, import) is attempted. See
// processing-service.ts's own comment at that call site for why it is
// one call covering every downstream outcome, not one per branch.
function resetStreakSuccess(id = "row-1") {
  return { data: [{ id }], error: null };
}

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

  describe("candidate-detail 404 (Ticket T8B Part 1)", () => {
    test("a 404 still under threshold routes to the dedicated not-found RPC and reports processing_failed", async () => {
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
        .mockResolvedValueOnce({ data: [{ id: "row-1", status: "processing_failed" }], error: null }); // finalize-not-found
      getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

      const result = await processZvooveInboundCandidate("row-1");

      expect(result).toEqual({ outcome: "processing_failed", errorCode: "not_found" });
      const call = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate_not_found");
      expect(call?.[1]).toEqual({ p_id: "row-1", p_claim_token: "token-a" });
      // Never routes through the generic finalize RPC for a 404.
      expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate")).toBeUndefined();
    });

    test("a 404 that crosses both thresholds reports candidate_not_found", async () => {
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce({ data: [{ id: "row-1", status: "candidate_not_found" }], error: null });
      getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

      const result = await processZvooveInboundCandidate("row-1");

      expect(result).toEqual({ outcome: "candidate_not_found" });
    });

    test("a lost claim while finalizing a 404 (P0002) is reported as claim_lost, not logged as an error", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
      getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

      const result = await processZvooveInboundCandidate("row-1");

      expect(result).toEqual({ outcome: "claim_lost" });
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });

  test("a non-404 candidate-GET failure still finalizes via the unmodified generic RPC — never touches the not-found streak in either direction", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [{}], error: null }); // generic finalize
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "processing_failed", errorCode: "timeout" });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({
      p_id: "row-1",
      p_claim_token: "token-a",
      p_status: "processing_failed",
      p_error_code: "timeout",
    });
    expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate_not_found")).toBeUndefined();
    expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_reset_candidate_not_found_streak")).toBeUndefined();
  });

  test("a successful GET resets the not-found streak exactly once, before any downstream branch, regardless of the eventual outcome", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce(resetStreakSuccess()) // reset streak
      .mockResolvedValueOnce({ data: [{}], error: null }); // office_unmapped finalize
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: { ...VALID_CANDIDATE, officeId: 999 } });
    fromMock.mockReturnValueOnce(branchLookup({ data: [], error: null }));

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "office_unmapped", officeId: 999 });
    const resetCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_reset_candidate_not_found_streak");
    expect(resetCall?.[1]).toEqual({ p_id: "row-1", p_claim_token: "token-a" });
    // The reset call precedes the office-mapping finalize in the actual call order.
    expect(rpcMock.mock.invocationCallOrder[rpcMock.mock.calls.indexOf(resetCall!)]).toBeLessThan(
      rpcMock.mock.invocationCallOrder[rpcMock.mock.calls.length - 1],
    );
  });

  test("a lost claim while resetting the streak after a successful GET is reported as claim_lost — no downstream branch is attempted", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0002" } }); // reset streak fails
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "claim_lost" });
    expect(fromMock).not.toHaveBeenCalled();
    expect(resolvePersonalnummerMock).not.toHaveBeenCalled();
  });

  test("an unmapped office finalizes as office_unmapped — before validation/resolution are ever attempted", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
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
    ["blank first name", { firstName: "" }],
    ["blank last name", { lastName: "" }],
  ])("%s finalizes as candidate_data_incomplete — no resolver call, no import attempt", async (_label, overrides) => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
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

  test.each([
    ["missing email", { email: null }],
    ["invalid email", { email: "not-an-email" }],
  ])("%s finalizes as email_missing (Ticket 2-5) — retryable, no resolver call, no import attempt", async (_label, overrides) => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
      .mockResolvedValueOnce({ data: [], error: null }) // no Office email correction (Ticket P1-C)
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({
      success: true,
      candidate: { ...VALID_CANDIDATE, ...overrides },
    });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "email_missing", officeId: 100 });
    const correctionCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_claimed_email_correction");
    expect(correctionCall?.[1]).toEqual({ p_id: "row-1", p_claim_token: "token-a" });
    expect(resolvePersonalnummerMock).not.toHaveBeenCalled();
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    expect(importCall).toBeUndefined();
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "email_missing", p_error_code: "email_missing" });
  });

  describe("Office email correction (Ticket P1-C)", () => {
    function queueEmailMissingCandidate(overrides: Record<string, unknown> = { email: null }) {
      getZvooveCandidateMock.mockResolvedValueOnce({
        success: true,
        candidate: { ...VALID_CANDIDATE, ...overrides },
      });
      fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    }

    test("a recorded correction is imported through the unchanged import RPC when Zvoove still has no email", async () => {
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce(resetStreakSuccess())
        .mockResolvedValueOnce({ data: [{ email: "corrected@example.invalid" }], error: null })
        .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-corrected" }], error: null });
      queueEmailMissingCandidate();
      resolvePersonalnummerFromCandidateIdMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

      const result = await processZvooveInboundCandidate("row-1", "candidate_id");

      expect(result).toEqual({ outcome: "imported", applicantId: "applicant-corrected" });
      const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
      expect(importCall?.[1]).toMatchObject({
        p_email: "corrected@example.invalid",
        p_first_name: "Jasin",
        p_last_name: "Testperson",
        p_personalnummer_source: "candidate_id",
      });
      expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate")).toBeUndefined();
    });

    test("a valid Zvoove email always wins — the correction is never even read", async () => {
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce(resetStreakSuccess())
        .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-zvoove-email" }], error: null });
      queueEmailMissingCandidate({});
      resolvePersonalnummerFromCandidateIdMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

      const result = await processZvooveInboundCandidate("row-1", "candidate_id");

      expect(result).toEqual({ outcome: "imported", applicantId: "applicant-zvoove-email" });
      expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_claimed_email_correction")).toBeUndefined();
      const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
      expect(importCall?.[1]).toMatchObject({ p_email: "jasin@example.invalid" });
    });

    test("a duplicate corrected email ends in identity_conflict — never merged into the existing applicant", async () => {
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce(resetStreakSuccess())
        .mockResolvedValueOnce({ data: [{ email: "taken@example.invalid" }], error: null })
        .mockResolvedValueOnce({ data: null, error: { code: "P0003" } }) // applicants_email_normalized_key
        .mockResolvedValueOnce({ data: [{}], error: null });
      queueEmailMissingCandidate();
      resolvePersonalnummerFromCandidateIdMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

      const result = await processZvooveInboundCandidate("row-1", "candidate_id");

      expect(result).toEqual({ outcome: "identity_conflict", officeId: 100 });
      const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
      expect(finalizeCall?.[1]).toMatchObject({ p_status: "identity_conflict" });
    });

    test("a lost claim during the correction lookup (P0002) stops without finalizing anything", async () => {
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce(resetStreakSuccess())
        .mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
      queueEmailMissingCandidate();

      const result = await processZvooveInboundCandidate("row-1", "candidate_id");

      expect(result).toEqual({ outcome: "claim_lost" });
      expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate")).toBeUndefined();
      expect(rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate")).toBeUndefined();
    });

    test("any other lookup error keeps the candidate email_missing and logs only the error code", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      rpcMock
        .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
        .mockResolvedValueOnce(resetStreakSuccess())
        .mockResolvedValueOnce({ data: null, error: { code: "XX000", message: "boom" } })
        .mockResolvedValueOnce({ data: [{}], error: null });
      queueEmailMissingCandidate();

      const result = await processZvooveInboundCandidate("row-1", "candidate_id");

      expect(result).toEqual({ outcome: "email_missing", officeId: 100 });
      expect(consoleErrorSpy).toHaveBeenCalledWith("zvoove_inbound_claimed_email_correction_failed", { code: "XX000" });
      consoleErrorSpy.mockRestore();
    });
  });

  test.each([
    ["missing phone1", { address: { phone1: null } }],
    ["missing address entirely", { address: undefined }],
  ])("%s (Ticket 2-5): phone no longer blocks import — proceeds to resolution/import with phone: null", async (_label, overrides) => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
      .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-nophone" }], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({
      success: true,
      candidate: { ...VALID_CANDIDATE, ...overrides },
    });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "imported", applicantId: "applicant-nophone" });
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    expect(importCall?.[1]).toMatchObject({ p_phone: null });
  });

  test("valid candidate data, unresolved Personalnummer, finalizes as personalnummer_unresolved — never invents one", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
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
      .mockResolvedValueOnce(resetStreakSuccess()) // reset streak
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
      p_personalnummer_source: "external_payroll_employee_number",
    });
  });

  test("CASE B: resolver returns a personalnummer completely different from the resource id — imports identically, same call shape as Case A", async () => {
    const caseBRow = { id: "row-2", zvoove_resource_id: "55555", claim_token: "token-b" };
    const caseBCandidate = { ...VALID_CANDIDATE, id: 55555 };
    rpcMock
      .mockResolvedValueOnce({ data: [caseBRow], error: null })
      .mockResolvedValueOnce(resetStreakSuccess("row-2"))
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
      "p_personalnummer_source",
    ].sort();
    expect(Object.keys(caseBArgs).sort()).toEqual(caseAArgKeys);
  });

  test("personalnummerSource='candidate_id' calls resolvePersonalnummerFromCandidateId, never resolvePersonalnummer, and threads the source into the import call", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
      .mockResolvedValueOnce({ data: [{ applicant_id: "applicant-candidate-id" }], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: VALID_CANDIDATE });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));
    resolvePersonalnummerFromCandidateIdMock.mockResolvedValueOnce({ resolved: true, personalnummer: "100007136" });

    const result = await processZvooveInboundCandidate("row-1", "candidate_id");

    expect(result).toEqual({ outcome: "imported", applicantId: "applicant-candidate-id" });
    expect(resolvePersonalnummerFromCandidateIdMock).toHaveBeenCalledWith(VALID_CANDIDATE);
    expect(resolvePersonalnummerMock).not.toHaveBeenCalled();
    const importCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_import_candidate");
    expect(importCall?.[1]).toMatchObject({ p_personalnummer_source: "candidate_id" });
  });

  test("a recognized identity conflict (P0003) finalizes as identity_conflict", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce(resetStreakSuccess())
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
      .mockResolvedValueOnce(resetStreakSuccess())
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
      .mockResolvedValueOnce(resetStreakSuccess())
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
      .mockResolvedValueOnce(resetStreakSuccess())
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
      .mockResolvedValueOnce(resetStreakSuccess())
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

  test("lists discovered/processing_failed/import_failed candidates, honoring the limit — candidate_not_found is deliberately never listed", async () => {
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
