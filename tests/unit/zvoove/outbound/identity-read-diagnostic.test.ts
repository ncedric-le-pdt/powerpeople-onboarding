import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

// Only the single GET entry point exists in this mock: any other zvoove
// operation (PUT/POST/binary) would be undefined and throw.
vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGet: vi.fn() }));

import { zvooveGet } from "@/lib/zvoove/http-client";
import { resolvePersonalnummerIdentity } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { logIdentityReadFailure, buildIdentityReadDiagnostic } from "@/lib/zvoove/outbound/identity-read-diagnostic";

const mockGet = vi.mocked(zvooveGet);

const PERSONALNUMMER = "300006125";
const RESOURCE_ID = "987654321";
const ATTEMPT_ID = "22222222-2222-2222-2222-222222222222";
const SECRET_VALUE = "TOP-SECRET-FIELD-VALUE";

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mockGet.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

function candidateBody(externalPayrollEmployeeNumber: number) {
  return { id: 987654321, officeId: 100, firstName: "Vorname", lastName: "Nachname", gender: "Male", externalPayrollEmployeeNumber };
}

function employeeBody(externalPayrollEmployeeNumber: number) {
  return { id: 987654321, officeId: 100, firstName: "Vorname", lastName: "Nachname", externalPayrollEmployeeNumber };
}

function fail(code: string, status?: number) {
  return { success: false as const, error: status === undefined ? { code } : { code, status } } as never;
}

async function resolveAndLog() {
  const identity = await resolvePersonalnummerIdentity(PERSONALNUMMER, "candidate", RESOURCE_ID);
  logIdentityReadFailure(identity, ATTEMPT_ID);
  return identity;
}

function loggedEvents() {
  return errorSpy.mock.calls.filter((call: unknown[]) => call[0] === "zvoove_identity_read_failed");
}

describe("zvoove_identity_read_failed diagnostics", () => {
  test.each([
    ["A: HTTP 500", "server_error", 500],
    ["B: HTTP 504", "server_error", 504],
    ["C: HTTP 429", "rate_limited", 429],
  ])("%s -> outcome unchanged, diagnostic carries code and status", async (_label, code, status) => {
    mockGet.mockResolvedValueOnce(fail(code, status));

    const identity = await resolveAndLog();

    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(loggedEvents()).toHaveLength(1);
    expect(loggedEvents()[0][1]).toEqual({
      operation: "candidate_get",
      stage: "primary",
      code,
      httpStatus: status,
      timedOut: false,
      networkError: false,
      responseFailure: null,
      durationMs: null,
      timeoutMs: null,
      retryAfterSec: null,
      traceId: null,
      schemaIssues: [],
      correlationId: ATTEMPT_ID,
    });
    // One GET only: no retry, no fallback after a non-404 failure.
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("D: timeout is flagged, no status", async () => {
    mockGet.mockResolvedValueOnce(fail("timeout"));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(loggedEvents()[0][1]).toMatchObject({ code: "timeout", httpStatus: null, timedOut: true, networkError: false, responseFailure: null });
  });

  test("E: network error is flagged", async () => {
    mockGet.mockResolvedValueOnce(fail("network_error"));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(loggedEvents()[0][1]).toMatchObject({ code: "network_error", httpStatus: null, timedOut: false, networkError: true });
  });

  test("F: unparseable body is reported as invalid_json", async () => {
    mockGet.mockResolvedValueOnce(fail("invalid_response", 200));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(loggedEvents()[0][1]).toMatchObject({ code: "invalid_response", httpStatus: 200, responseFailure: "invalid_json" });
  });

  test("G: schema failure is reported as schema_validation_failed and leaks no received value", async () => {
    mockGet.mockResolvedValueOnce({
      success: true,
      data: { id: 987654321, officeId: 100, firstName: "Vorname", lastName: "Nachname", gender: SECRET_VALUE },
    });
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_response_incompatible" });
    expect(loggedEvents()[0][1]).toMatchObject({ code: "invalid_response", httpStatus: null, responseFailure: "schema_validation_failed" });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET_VALUE);
  });

  test("fallback failure after a primary 404 is attributed to the employee lookup, stage fallback", async () => {
    mockGet.mockResolvedValueOnce(fail("not_found", 404)).mockResolvedValueOnce(fail("server_error", 503));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(loggedEvents()).toHaveLength(1);
    expect(loggedEvents()[0][1]).toMatchObject({ operation: "employee_get", stage: "fallback", code: "server_error", httpStatus: 503 });
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  test("the event is logged at most once per failure", async () => {
    mockGet.mockResolvedValueOnce(fail("server_error", 500));
    const identity = await resolvePersonalnummerIdentity(PERSONALNUMMER, "candidate", RESOURCE_ID);
    logIdentityReadFailure(identity, ATTEMPT_ID);
    logIdentityReadFailure(identity, ATTEMPT_ID);
    expect(loggedEvents()).toHaveLength(1);
  });

  test("a missing or malformed correlation id is logged as null, never as given", async () => {
    mockGet.mockResolvedValueOnce(fail("server_error", 500));
    const identity = await resolvePersonalnummerIdentity(PERSONALNUMMER, "candidate", RESOURCE_ID);
    logIdentityReadFailure(identity, `${PERSONALNUMMER}-not-a-uuid`);
    expect(loggedEvents()[0][1]).toMatchObject({ correlationId: null });
  });
});

describe("outcomes that are not read failures stay silent and unchanged", () => {
  test("H: primary 404 then fallback success", async () => {
    mockGet.mockResolvedValueOnce(fail("not_found", 404)).mockResolvedValueOnce({ success: true, data: employeeBody(300006125) });
    const identity = await resolveAndLog();
    expect(identity).toMatchObject({ resolved: true, resourceType: "employee", changed: true });
    expect(loggedEvents()).toHaveLength(0);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  test("I: 404 on both -> reconciliation required, no diagnostic event", async () => {
    mockGet.mockResolvedValueOnce(fail("not_found", 404)).mockResolvedValueOnce(fail("not_found", 404));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_identity_reconciliation_required" });
    expect(loggedEvents()).toHaveLength(0);
  });

  test("J: Personalnummer mismatch -> unchanged, no diagnostic event", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: candidateBody(111111111) });
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
    expect(loggedEvents()).toHaveLength(0);
  });

  test("success is not logged", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: candidateBody(300006125) });
    const identity = await resolveAndLog();
    expect(identity).toMatchObject({ resolved: true, changed: false });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("K: privacy", () => {
  test("logged arguments contain only the allowlisted keys and no identifiers", async () => {
    mockGet.mockResolvedValueOnce({
      success: false,
      error: {
        code: "server_error",
        status: 500,
        // Anything extra on an error object must not be carried through.
        problem: { detail: `${PERSONALNUMMER} ${RESOURCE_ID} Vorname`, path: `/v3/candidates/${RESOURCE_ID}` },
        message: "raw message with Authorization: Bearer abc",
        stack: "stack with /v3/candidates/987654321",
      },
    } as never);
    await resolveAndLog();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const payload = loggedEvents()[0][1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["code", "correlationId", "durationMs", "httpStatus", "networkError", "operation", "responseFailure", "retryAfterSec", "schemaIssues", "stage", "timedOut", "timeoutMs", "traceId"].sort(),
    );
    const serialized = JSON.stringify(errorSpy.mock.calls);
    for (const forbidden of [PERSONALNUMMER, RESOURCE_ID, "Vorname", "Nachname", "Bearer", "/v3/", "stack", "message"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  test("an unknown error code or out-of-range status is sanitized", () => {
    const diagnostic = buildIdentityReadDiagnostic("candidate_get", "primary", { code: "weird\nvalue" as never, status: 99999 });
    expect(diagnostic).toMatchObject({ code: "unknown", httpStatus: null });
  });

  test("a failing console.error never propagates, and repeated logging stays silent", async () => {
    mockGet.mockResolvedValueOnce(fail("server_error", 500));
    const identity = await resolvePersonalnummerIdentity(PERSONALNUMMER, "candidate", RESOURCE_ID);
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });

    // The diagnostic is registered, so logging reaches console.error, which throws.
    errorSpy.mockImplementation(() => {
      throw new Error("sink failure");
    });
    expect(() => logIdentityReadFailure(identity, ATTEMPT_ID)).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // The entry was consumed before the failing write: a second call does nothing.
    expect(() => logIdentityReadFailure(identity, ATTEMPT_ID)).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    // The result itself is untouched by the logger failure.
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
  });
});

describe("diagnostic construction cannot change the resolver outcome", () => {
  // `status` is read only by the diagnostic builder; a throwing getter makes
  // its construction fail without touching what the resolver itself reads.
  function poisonedFailure(code: string) {
    const error: Record<string, unknown> = { code };
    Object.defineProperty(error, "status", {
      get() {
        throw new Error("boom");
      },
    });
    return { success: false as const, error } as never;
  }

  test("builder returns a minimal diagnostic instead of throwing", () => {
    const error = poisonedFailure("server_error") as unknown as { error: never };
    expect(buildIdentityReadDiagnostic("candidate_get", "primary", error.error)).toEqual({
      operation: "candidate_get",
      stage: "primary",
      code: "unknown",
      httpStatus: null,
      timedOut: false,
      networkError: false,
      responseFailure: null,
      durationMs: null,
      timeoutMs: null,
      retryAfterSec: null,
      traceId: null,
      schemaIssues: [],
    });
  });

  test("primary non-404 still yields zvoove_read_failed, with one GET and a minimal event", async () => {
    mockGet.mockResolvedValueOnce(poisonedFailure("server_error"));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(loggedEvents()[0][1]).toMatchObject({ code: "unknown", httpStatus: null, correlationId: ATTEMPT_ID });
  });

  test("primary 404 still falls back and succeeds", async () => {
    mockGet.mockResolvedValueOnce(poisonedFailure("not_found")).mockResolvedValueOnce({ success: true, data: employeeBody(300006125) });
    const identity = await resolveAndLog();
    expect(identity).toMatchObject({ resolved: true, resourceType: "employee", changed: true });
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(loggedEvents()).toHaveLength(0);
  });

  test("404 on both still yields reconciliation required", async () => {
    mockGet.mockResolvedValueOnce(poisonedFailure("not_found")).mockResolvedValueOnce(poisonedFailure("not_found"));
    const identity = await resolveAndLog();
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_identity_reconciliation_required" });
  });
});

describe("L: the instrumentation adds no requests", () => {
  test("a failed read issues exactly the GETs the resolver always did", async () => {
    mockGet.mockResolvedValueOnce(fail("timeout"));
    await resolveAndLog();
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(String(mockGet.mock.calls[0][0])).toMatch(/^\/temp-staffing-de\/v3\/candidates\//);
  });
});
