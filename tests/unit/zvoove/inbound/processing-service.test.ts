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

function branchLookup(result: { data: unknown; error: unknown }) {
  return { select: () => ({ eq: () => Promise.resolve(result) }) };
}

const CLAIMED_ROW = { id: "row-1", zvoove_resource_id: "100007136", claim_token: "token-a" };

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

  test("an unmapped office finalizes as office_unmapped", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({
      success: true,
      candidate: { id: 100007136, officeId: 999, firstName: "A", lastName: "B" },
    });
    fromMock.mockReturnValueOnce(branchLookup({ data: [], error: null }));

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "office_unmapped", officeId: 999 });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "office_unmapped", p_zvoove_office_id: 999 });
  });

  test("a mapped office finalizes as personalnummer_unresolved — never invents a personalnummer", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{}], error: null });
    getZvooveCandidateMock.mockResolvedValueOnce({
      success: true,
      candidate: { id: 100007136, officeId: 100, firstName: "Jasin", lastName: "Testperson" },
    });
    fromMock.mockReturnValueOnce(branchLookup({ data: [{ branch: "Mannheim" }], error: null }));

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "personalnummer_unresolved", officeId: 100 });
    const finalizeCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_finalize_candidate");
    expect(finalizeCall?.[1]).toMatchObject({ p_status: "personalnummer_unresolved", p_zvoove_office_id: 100, p_error_code: null });
  });

  test("a finalize that fails with a token-mismatch reports claim_lost, never crashing", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0002", message: "claim not found or already finalized" } });
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });

    const result = await processZvooveInboundCandidate("row-1");

    expect(result).toEqual({ outcome: "claim_lost" });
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

  test("lists only discovered/processing_failed candidates, honoring the limit", async () => {
    const inMock = vi.fn(() => ({ limit: vi.fn(() => Promise.resolve({ data: [], error: null })) }));
    fromMock.mockReturnValueOnce({ select: () => ({ in: inMock }) });

    await runZvooveInboundProcessingPass(5);

    expect(inMock).toHaveBeenCalledWith("status", ["discovered", "processing_failed"]);
  });

  test("a list-query failure returns an empty summary rather than throwing", async () => {
    fromMock.mockReturnValueOnce({
      select: () => ({ in: () => ({ limit: () => Promise.resolve({ data: null, error: { code: "UNKNOWN" } }) }) }),
    });

    const summary = await runZvooveInboundProcessingPass();

    expect(summary).toEqual({ attempted: 0, outcomes: {} });
  });
});
