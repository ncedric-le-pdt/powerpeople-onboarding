import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { POST } from "@/app/api/internal/zvoove-onboarding/run/route";

vi.mock("server-only", () => ({}));

// classifyOnboardingCycle is deliberately left as the REAL implementation
// (already exhaustively unit-tested on its own in onboarding-cycle.test.ts)
// — only the DB/network-touching entry point, runZvooveOnboardingCycle, is
// mocked. This lets these tests also prove the route wires real summaries
// to the correct HTTP status via the real classifier, not a re-stubbed one.
const runCycleMock = vi.fn();
vi.mock("@/lib/zvoove/onboarding-cycle", async () => {
  const actual = await vi.importActual<typeof import("@/lib/zvoove/onboarding-cycle")>("@/lib/zvoove/onboarding-cycle");
  return {
    ...actual,
    runZvooveOnboardingCycle: (...args: unknown[]) => runCycleMock(...args),
  };
});

const ORIGINAL_SECRET = process.env.ZVOOVE_ONBOARDING_CRON_SECRET;
const SECRET = "test-onboarding-cron-secret-value";

function request(authorization?: string): Request {
  const headers = new Headers();
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return new Request("http://127.0.0.1:3000/api/internal/zvoove-onboarding/run", { method: "POST", headers });
}

const NOMINAL_SUMMARY = {
  ingestion: { status: "completed", result: { outcome: "completed", discovered: 0, pagesRead: 1, advancedTo: "2026-01-01T00:00:00.000Z" } },
  processing: { status: "completed", result: { attempted: 0, outcomes: {} } },
  invitations: { status: "completed", result: { configured: true, reconciledCount: 0, attempted: 0, outcomes: {} } },
};

describe("POST /api/internal/zvoove-onboarding/run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ZVOOVE_ONBOARDING_CRON_SECRET = SECRET;
  });

  afterEach(() => {
    process.env.ZVOOVE_ONBOARDING_CRON_SECRET = ORIGINAL_SECRET;
  });

  test("missing ZVOOVE_ONBOARDING_CRON_SECRET configuration returns 503 before any auth check", async () => {
    delete process.env.ZVOOVE_ONBOARDING_CRON_SECRET;

    const response = await POST(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(503);
    expect(runCycleMock).not.toHaveBeenCalled();
  });

  test("no Authorization header is rejected", async () => {
    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(runCycleMock).not.toHaveBeenCalled();
  });

  test("Authorization header without a Bearer prefix is rejected", async () => {
    const response = await POST(request(SECRET));

    expect(response.status).toBe(401);
    expect(runCycleMock).not.toHaveBeenCalled();
  });

  test("empty bearer value is rejected", async () => {
    const response = await POST(request("Bearer "));

    expect(response.status).toBe(401);
    expect(runCycleMock).not.toHaveBeenCalled();
  });

  test("wrong secret is rejected with the same generic status/message as a missing one", async () => {
    const wrong = await POST(request("Bearer wrong-value"));
    const missing = await POST(request());

    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "Unauthorized." });
    expect(await missing.json()).toEqual({ error: "Unauthorized." });
  });

  test("correct secret invokes exactly one cycle and returns its summary as the body", async () => {
    runCycleMock.mockResolvedValueOnce(NOMINAL_SUMMARY);

    const response = await POST(request(`Bearer ${SECRET}`));

    expect(runCycleMock).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(NOMINAL_SUMMARY);
  });

  test("a configuration_missing classification (ingestion configuration_error) maps to 503", async () => {
    runCycleMock.mockResolvedValueOnce({
      ...NOMINAL_SUMMARY,
      ingestion: { status: "completed", result: { outcome: "failed", reason: "configuration_error", pagesRead: 0 } },
    });

    const response = await POST(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(503);
  });

  test("a configuration_missing classification (invitations configured=false) maps to 503", async () => {
    runCycleMock.mockResolvedValueOnce({
      ...NOMINAL_SUMMARY,
      invitations: { status: "completed", result: { configured: false, reconciledCount: 0, attempted: 0, outcomes: {} } },
    });

    const response = await POST(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(503);
  });

  test("an unexpected_error classification (a stage threw) maps to 500, with the summary still returned", async () => {
    runCycleMock.mockResolvedValueOnce({
      ...NOMINAL_SUMMARY,
      processing: { status: "threw", errorName: "Error" },
    });

    const response = await POST(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.processing).toEqual({ status: "threw", errorName: "Error" });
  });

  test("ingestion not_activated/lease_busy still map to 200 (expected, not a failure)", async () => {
    runCycleMock.mockResolvedValueOnce({
      ...NOMINAL_SUMMARY,
      ingestion: { status: "completed", result: { outcome: "not_activated" } },
    });
    const notActivated = await POST(request(`Bearer ${SECRET}`));
    expect(notActivated.status).toBe(200);

    runCycleMock.mockResolvedValueOnce({
      ...NOMINAL_SUMMARY,
      ingestion: { status: "completed", result: { outcome: "lease_busy" } },
    });
    const leaseBusy = await POST(request(`Bearer ${SECRET}`));
    expect(leaseBusy.status).toBe(200);
  });

  test("runZvooveOnboardingCycle itself throwing (unexpected, should never happen) returns a generic 500 with no summary", async () => {
    runCycleMock.mockImplementationOnce(() => {
      throw new Error("orchestrator glue bug");
    });

    const response = await POST(request(`Bearer ${SECRET}`));

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ error: "Internal error." });
    expect(JSON.stringify(body)).not.toContain("orchestrator glue bug");
  });

  test("the configured secret value is never present in any response body", async () => {
    runCycleMock.mockResolvedValue(NOMINAL_SUMMARY);

    const responses = await Promise.all([
      POST(request()),
      POST(request("Bearer wrong")),
      POST(request(`Bearer ${SECRET}`)),
    ]);

    for (const response of responses) {
      const bodyText = JSON.stringify(await response.json());
      expect(bodyText).not.toContain(SECRET);
    }
  });
});
