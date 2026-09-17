import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { zvooveGet } from "@/lib/zvoove/http-client";

vi.mock("server-only", () => ({}));

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function malformedJsonResponse(status: number): Response {
  return {
    status,
    json: () => Promise.reject(new SyntaxError("Unexpected token in JSON")),
  } as unknown as Response;
}

describe("zvooveGet", () => {
  let envSnapshot: NodeJS.ProcessEnv;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = envSnapshot;
    vi.unstubAllGlobals();
    consoleErrorSpy.mockRestore();
  });

  test("configuration_error when ZVOOVE_API_KEY is missing — never calls fetch", async () => {
    delete process.env.ZVOOVE_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "configuration_error" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a successful 200 GET returns the parsed JSON body", async () => {
    const body = { id: 100007136, officeId: 100, firstName: "Jasin", lastName: "Testperson" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, body)));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: true, data: body });
  });

  test("sends Authorization: Bearer <key> and no X-MANDANT-ID header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.zvoove.cloud/temp-staffing-de/v3/candidates/100007136");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-only-fake-key-value");
    expect(headers).not.toHaveProperty("X-MANDANT-ID");
  });

  test.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
    [429, "rate_limited"],
    [500, "server_error"],
    [503, "server_error"],
  ] as const)("HTTP %d normalizes to %s", async (status, code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, { message: "irrelevant body" })));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code, status } });
  });

  test("an unexpected 2xx/3xx status (not 200) normalizes to unexpected_status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(204, null)));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 204 } });
  });

  test("a timeout (AbortError) normalizes to timeout, not network_error", async () => {
    const abortError = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "timeout" } });
  });

  test("a network-level failure normalizes to network_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "network_error" } });
  });

  test("malformed JSON on an otherwise-200 response normalizes to invalid_response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(malformedJsonResponse(200)));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "invalid_response", status: 200 } });
  });

  test("the raw response body is never surfaced in the returned error, only code/status", async () => {
    const sensitiveBody = { secret: "should never leak", personalData: "Jasin Testperson" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, sensitiveBody)));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(JSON.stringify(result)).not.toContain("should never leak");
    expect(JSON.stringify(result)).not.toContain("Jasin");
  });

  test("a 404 never logs anything — it is routine, expected control flow for the resource resolver's fallback check, not an error worth logging by this layer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(404, { message: "not found" })));

    await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  test("this layer never logs anything itself on any failure — logging is left to higher-level orchestration", async () => {
    const scenarios: Array<() => void> = [
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, {}))),
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, { secret: "should never leak" }))),
      () => vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed"))),
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(malformedJsonResponse(200))),
    ];

    for (const setUp of scenarios) {
      setUp();
      await zvooveGet("/temp-staffing-de/v3/candidates/100007136");
      vi.unstubAllGlobals();
    }

    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
