import { beforeEach, describe, expect, test, vi } from "vitest";

// EIN-03: the database call carries network arguments only when the action supplied them, so with
// collection off the call is byte-for-byte the previous one.
vi.mock("server-only", () => ({}));

const { rpcMock, selectMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), selectMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: selectMock }) }) }),
  }),
}));
vi.mock("@/lib/applicants/profile-service", () => ({}));
vi.mock("@/lib/applicants/document-service", () => ({}));
vi.mock("@/lib/bank/ensure-identification", () => ({ ensureBankIdentification: async () => undefined }));

const { submitApplicantOnboarding } = await import("@/lib/applicants/review-service");

const EVIDENCE = {
  formVersion: "2026-10-26-v2",
  catalogSha256: "a".repeat(64),
  sessionResumeTokenId: "11111111-1111-4111-8111-111111111111",
  reviewedBank: { accountSha256: "b".repeat(64), bankSha256: "c".repeat(64) },
};
const PAYLOAD = {
  informationCorrect: true,
  privacyNoticeAcknowledged: true,
  documentAuthenticityConfirmed: false,
  privacyNoticeVersion: "v1",
};

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: null, error: null });
  selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: "2026-10-06T10:00:00Z" }, error: null });
});

describe("submitApplicantOnboarding network arguments", () => {
  test("without network evidence the RPC arguments contain no network keys", async () => {
    await submitApplicantOnboarding("applicant-1", PAYLOAD, EVIDENCE);
    const args = rpcMock.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.keys(args)).not.toContain("p_client_ip");
    expect(Object.keys(args)).not.toContain("p_user_agent");
  });

  test("with network evidence the address and User-Agent are passed as separate arguments", async () => {
    await submitApplicantOnboarding("applicant-1", PAYLOAD, {
      ...EVIDENCE,
      network: { clientIp: "203.0.113.7", userAgent: "TestBrowser/1.0" },
    });
    expect(rpcMock.mock.calls[0][1]).toMatchObject({ p_client_ip: "203.0.113.7", p_user_agent: "TestBrowser/1.0" });
  });

  test("an unavailable address is passed as null, never invented", async () => {
    await submitApplicantOnboarding("applicant-1", PAYLOAD, { ...EVIDENCE, network: { clientIp: null, userAgent: null } });
    expect(rpcMock.mock.calls[0][1]).toMatchObject({ p_client_ip: null, p_user_agent: null });
  });

  test("a failure never logs the address or the User-Agent", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000", message: "boom 203.0.113.7" } });
    await submitApplicantOnboarding("applicant-1", PAYLOAD, {
      ...EVIDENCE,
      network: { clientIp: "203.0.113.7", userAgent: "TestBrowser/1.0" },
    });
    expect(JSON.stringify(spy.mock.calls)).not.toContain("203.0.113.7");
    expect(JSON.stringify(spy.mock.calls)).not.toContain("TestBrowser");
  });
});
