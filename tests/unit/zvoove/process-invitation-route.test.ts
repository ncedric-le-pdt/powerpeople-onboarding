import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { POST } from "@/app/api/internal/zvoove-onboarding/process-invitation/route";

vi.mock("server-only", () => ({}));

const processInvitationForApplicantMock = vi.fn();
vi.mock("@/lib/zvoove/invitation/targeted-processing-service", () => ({
  processInvitationForApplicant: (...args: unknown[]) => processInvitationForApplicantMock(...args),
}));

const ORIGINAL_SECRET = process.env.ZVOOVE_TARGETED_INVITATION_CRON_SECRET;
const SECRET = "test-targeted-invitation-cron-secret-value";
const VALID_APPLICANT_ID = "11111111-1111-4111-8111-111111111111";

function request(body: unknown, authorization?: string): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return new Request("http://127.0.0.1:3000/api/internal/zvoove-onboarding/process-invitation", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("POST /api/internal/zvoove-onboarding/process-invitation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ZVOOVE_TARGETED_INVITATION_CRON_SECRET = SECRET;
  });

  afterEach(() => {
    process.env.ZVOOVE_TARGETED_INVITATION_CRON_SECRET = ORIGINAL_SECRET;
  });

  test("missing ZVOOVE_TARGETED_INVITATION_CRON_SECRET configuration returns 503 before any auth check", async () => {
    delete process.env.ZVOOVE_TARGETED_INVITATION_CRON_SECRET;

    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }, `Bearer ${SECRET}`));

    expect(response.status).toBe(503);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("missing authorization header is rejected", async () => {
    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }));

    expect(response.status).toBe(401);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("wrong bearer secret is rejected", async () => {
    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }, "Bearer wrong-secret"));

    expect(response.status).toBe(401);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("malformed applicantId (not a UUID) is rejected with 400 before calling the service", async () => {
    const response = await POST(request({ applicantId: "not-a-uuid" }, `Bearer ${SECRET}`));

    expect(response.status).toBe(400);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("missing applicantId is rejected with 400", async () => {
    const response = await POST(request({}, `Bearer ${SECRET}`));

    expect(response.status).toBe(400);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("unknown/additional body properties are rejected (strict schema)", async () => {
    const response = await POST(
      request({ applicantId: VALID_APPLICANT_ID, email: "someone@example.invalid" }, `Bearer ${SECRET}`),
    );

    expect(response.status).toBe(400);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("non-JSON body is rejected with 400", async () => {
    const headers = new Headers({ "content-type": "application/json", authorization: `Bearer ${SECRET}` });
    const malformed = new Request("http://127.0.0.1:3000/api/internal/zvoove-onboarding/process-invitation", {
      method: "POST",
      headers,
      body: "not json",
    });

    const response = await POST(malformed);

    expect(response.status).toBe(400);
    expect(processInvitationForApplicantMock).not.toHaveBeenCalled();
  });

  test("authorized, valid request delegates to the service with exactly the requested applicantId, and the response contains only the outcome", async () => {
    processInvitationForApplicantMock.mockResolvedValueOnce({ outcome: "sent" });

    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }, `Bearer ${SECRET}`));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(processInvitationForApplicantMock).toHaveBeenCalledWith(VALID_APPLICANT_ID);
    expect(processInvitationForApplicantMock).toHaveBeenCalledTimes(1);
    expect(json).toEqual({ outcome: "sent" });
  });

  test("response never includes applicantId or any field beyond outcome, even though the caller supplied applicantId", async () => {
    processInvitationForApplicantMock.mockResolvedValueOnce({ outcome: "not_eligible" });

    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }, `Bearer ${SECRET}`));
    const json = await response.json();

    expect(Object.keys(json)).toEqual(["outcome"]);
  });

  test("a 'failed' outcome's errorCode is never included in the HTTP response", async () => {
    processInvitationForApplicantMock.mockResolvedValueOnce({ outcome: "failed", errorCode: "provider_error" });

    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }, `Bearer ${SECRET}`));
    const json = await response.json();

    expect(json).toEqual({ outcome: "failed" });
  });

  test("an unexpected exception from the service is reported as a generic 500, never a stack trace or internal detail", async () => {
    processInvitationForApplicantMock.mockRejectedValueOnce(new Error("boom"));

    const response = await POST(request({ applicantId: VALID_APPLICANT_ID }, `Bearer ${SECRET}`));
    const json = await response.json();

    expect(response.status).toBe(500);
    expect(json).toEqual({ error: "Internal error." });
  });
});
