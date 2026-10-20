import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart, zvoovePut } from "@/lib/zvoove/http-client";

vi.mock("server-only", () => ({}));

// Every failed call now also carries how long it ran and the timeout that bound it.
const TIMING = { durationMs: expect.any(Number), timeoutMs: expect.any(Number) };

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

// A 204 has no body by contract — .json() must never be called on it.
// Any call fails the test immediately rather than returning a value,
// so a regression back to unconditional body-parsing is caught here
// even if the returned result would otherwise look correct.
function noBodyResponse(status: number): Response {
  return {
    status,
    json: () => {
      throw new Error("zvoovePut must not call .json() on a 204 No Content response");
    },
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

    expect(result).toEqual({ success: false, error: { code, status, ...TIMING } });
  });

  test("an unexpected 2xx/3xx status (not 200) normalizes to unexpected_status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(204, null)));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 204, ...TIMING } });
  });

  test("a timeout (AbortError) normalizes to timeout, not network_error", async () => {
    const abortError = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });

  test("a network-level failure normalizes to network_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "network_error", ...TIMING } });
  });

  test("malformed JSON on an otherwise-200 response normalizes to invalid_response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(malformedJsonResponse(200)));

    const result = await zvooveGet("/temp-staffing-de/v3/candidates/100007136");

    expect(result).toEqual({ success: false, error: { code: "invalid_response", status: 200, ...TIMING } });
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

describe("zvoovePut", () => {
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

  test("204 No Content is success, with no data and no body parsed — the documented candidate PUT response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(noBodyResponse(204)));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: true, data: null });
  });

  test("200 with a JSON body is success — the documented employee PUT response", async () => {
    const body = { id: 400000009 };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, body)));

    const result = await zvoovePut("/temp-staffing-de/v3/employees/400000009", { firstName: "Jasin" });

    expect(result).toEqual({ success: true, data: body });
  });

  test("sends PUT with Authorization: Bearer <key>, Content-Type: application/json, and a JSON-serialized body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(noBodyResponse(204));
    vi.stubGlobal("fetch", fetchMock);

    const requestBody = { firstName: "Jasin", lastName: "Beispiel" };
    await zvoovePut("/temp-staffing-de/v5/candidates/300006125", requestBody);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.zvoove.cloud/temp-staffing-de/v5/candidates/300006125");
    expect(init.method).toBe("PUT");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-only-fake-key-value");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(init.body).toBe(JSON.stringify(requestBody));
  });

  test("the Authorization header value is never present in the returned result", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(noBodyResponse(204)));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(JSON.stringify(result)).not.toContain("test-only-fake-key-value");
  });

  test.each([
    [400, "unexpected_status"],
    [401, "unauthorized"],
    [404, "not_found"],
    [429, "rate_limited"],
    [500, "server_error"],
    [503, "server_error"],
  ] as const)("HTTP %d normalizes to %s", async (status, code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, { message: "irrelevant body" })));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: false, error: { code, status, ...TIMING } });
  });

  test("a timeout (AbortError) normalizes to timeout, not network_error", async () => {
    const abortError = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });

  test("a network-level failure normalizes to network_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: false, error: { code: "network_error", ...TIMING } });
  });

  test("never retries automatically — exactly one fetch call regardless of outcome", async () => {
    const scenarios: Array<() => void> = [
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(noBodyResponse(204))),
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, {}))),
      () => vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed"))),
    ];

    for (const setUp of scenarios) {
      setUp();
      await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });
      expect(fetch).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    }
  });

  test("malformed JSON on an otherwise-200 response is treated as success with no data, not a parse failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(malformedJsonResponse(200)));

    const result = await zvoovePut("/temp-staffing-de/v3/employees/400000009", { firstName: "Jasin" });

    expect(result).toEqual({ success: true, data: null });
  });

  test("this layer never logs anything itself on any failure", async () => {
    const scenarios: Array<() => void> = [
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, {}))),
      () => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, { secret: "should never leak" }))),
      () => vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed"))),
    ];

    for (const setUp of scenarios) {
      setUp();
      await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });
      vi.unstubAllGlobals();
    }

    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  test("configuration_error when ZVOOVE_API_KEY is missing — never calls fetch", async () => {
    delete process.env.ZVOOVE_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: false, error: { code: "configuration_error" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("zvoovePostJson — Ticket T11 candidate Kontakt creation", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
  });

  afterEach(() => {
    process.env = envSnapshot;
    vi.unstubAllGlobals();
  });

  test("sends POST with Authorization, Content-Type: application/json, and a JSON-serialized body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, [7]));
    vi.stubGlobal("fetch", fetchMock);

    const body = [{ contactTypeId: "PA", completed: true }];
    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", body);

    expect(result).toEqual({ success: true, data: [7] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.zvoove.cloud/temp-staffing-de/v1/candidates/100007136/contacts");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(init.body).toBe(JSON.stringify(body));
  });

  test("201 is accepted as success (the documented Kontakt-create response)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(201, [7])));
    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", []);
    expect(result.success).toBe(true);
  });

  test("a timeout normalizes to timeout — the ambiguous-write signal", async () => {
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", []);

    expect(result).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });

  test("a network-level failure normalizes to network_error — also an ambiguous-write signal", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", []);

    expect(result).toEqual({ success: false, error: { code: "network_error", ...TIMING } });
  });

  test("a definitive 400 normalizes to unexpected_status, never ambiguous", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(400, { message: "bad request" })));

    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", []);

    expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
  });
});

describe("zvoovePostMultipart — Ticket T11 file upload (candidate Kontakt file / employee direct file)", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
  });

  afterEach(() => {
    process.env = envSnapshot;
    vi.unstubAllGlobals();
  });

  test("sends a multipart FormData body with the file under the given field name and every defined field appended", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, { contactId: 5, contactDbId: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await zvoovePostMultipart(
      "/temp-staffing-de/v2/candidates/100007136/contacts/files",
      { ContactId: "5", FileType: "File" },
      { buffer: Buffer.from("file-bytes"), filename: "id.pdf", mimeType: "application/pdf" },
      "File",
    );

    expect(result).toEqual({ success: true, data: { contactId: 5, contactDbId: 0 } });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get("ContactId")).toBe("5");
    expect(form.get("FileType")).toBe("File");
    const filePart = form.get("File") as File;
    expect(filePart.name).toBe("id.pdf");
    expect(filePart.type).toBe("application/pdf");
  });

  test("never sets Content-Type manually — left to fetch's own multipart boundary handling", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);

    await zvoovePostMultipart(
      "/temp-staffing-de/v1/employees/400000009/files",
      {},
      { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" },
      "File",
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBeUndefined();
  });

  test("an undefined field value is omitted from the form, never sent as the string 'undefined'", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);

    await zvoovePostMultipart(
      "/temp-staffing-de/v1/employees/400000009/files",
      { Description: undefined },
      { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" },
      "File",
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const form = init.body as FormData;
    expect(form.has("Description")).toBe(false);
  });

  test("a timeout normalizes to timeout — the ambiguous-write signal an upload adapter must reconcile, never retry blindly", async () => {
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvoovePostMultipart(
      "/temp-staffing-de/v2/candidates/100007136/contacts/files",
      {},
      { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" },
      "File",
    );

    expect(result).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });

  test("a definitive 400 normalizes to unexpected_status — a clean, safely-retryable failure, never ambiguous", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(400, { message: "bad request" })));

    const result = await zvoovePostMultipart(
      "/temp-staffing-de/v2/candidates/100007136/contacts/files",
      {},
      { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" },
      "File",
    );

    expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
  });
});

describe("zvooveGetBinary — Ticket T11 document content read-back for checksum verification", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
  });

  afterEach(() => {
    process.env = envSnapshot;
    vi.unstubAllGlobals();
  });

  test("returns the raw bytes as a Buffer, never calling .json()", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const response = {
      status: 200,
      arrayBuffer: () => Promise.resolve(bytes.buffer),
      json: () => {
        throw new Error("zvooveGetBinary must never call .json()");
      },
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    const result = await zvooveGetBinary("/temp-staffing-de/v1/documents/5/0/content");

    expect(result.success).toBe(true);
    if (result.success) {
      expect(Buffer.compare(result.data, Buffer.from(bytes))).toBe(0);
    }
  });

  test("a 404 normalizes to not_found", async () => {
    const response = { status: 404, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    const result = await zvooveGetBinary("/temp-staffing-de/v1/documents/5/0/content");

    expect(result).toEqual({ success: false, error: { code: "not_found", status: 404, ...TIMING } });
  });

  test("a timeout normalizes to timeout", async () => {
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvooveGetBinary("/temp-staffing-de/v1/documents/5/0/content");

    expect(result).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });
});

describe("HTTP 400 ProblemDetails diagnostics — zvoovePostJson / zvoovePostMultipart only", () => {
  let envSnapshot: NodeJS.ProcessEnv;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  const API_KEY = "test-only-fake-key-value";

  const PROBLEM = {
    type: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
    title: "One or more validation errors occurred.",
    status: 400,
    detail: "Contact type 'AE' is not valid for candidate 100007164",
    instance: "/temp-staffing-de/v2/candidates/100007164/contacts",
    errors: { ContactTypeId: ["The value 'AE' is not valid for Max Mustermann."] },
    traceId: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  };

  const EXPECTED_SUMMARY = {
    type: PROBLEM.type,
    title: PROBLEM.title,
    status: 400,
    validationFields: ["ContactTypeId"],
    traceId: PROBLEM.traceId,
    detailPresent: true,
    detailLength: PROBLEM.detail.length,
  };

  const withoutTitle = (summary: typeof EXPECTED_SUMMARY) => {
    const copy: Partial<typeof EXPECTED_SUMMARY> = { ...summary };
    delete copy.title;
    return copy;
  };

  function problemResponse(body: string, contentType: string | null, status = 400): Response {
    return new Response(body, { status, headers: contentType ? { "content-type": contentType } : {} });
  }

  // Both write functions share one diagnostics path — every case below
  // runs against each of them.
  const callers: [string, () => ReturnType<typeof zvoovePostJson>][] = [
    ["zvoovePostJson", () => zvoovePostJson("/temp-staffing-de/v2/candidates/100007164/contacts", { contactTypeId: "AE", completed: true })],
    [
      "zvoovePostMultipart",
      () =>
        zvoovePostMultipart(
          "/temp-staffing-de/v2/candidates/100007164/contacts/files",
          { ContactId: "1", FileType: "File" },
          { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" },
          "File",
        ),
    ],
  ];

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.ZVOOVE_API_KEY = API_KEY;
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = envSnapshot;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    consoleErrorSpy.mockRestore();
  });

  describe.each(callers)("%s", (_name, call) => {
    test("400 application/json ProblemDetails attaches the sanitized summary, code/status unchanged", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/json; charset=utf-8")));

      const result = await call();

      expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400, problem: EXPECTED_SUMMARY, traceId: PROBLEM.traceId, ...TIMING } });
    });

    test("400 application/problem+json attaches the sanitized summary likewise", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

      const result = await call();

      expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400, problem: EXPECTED_SUMMARY, traceId: PROBLEM.traceId, ...TIMING } });
    });

    test("the raw body, detail content, instance, validation messages and the API key never appear in the returned result", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

      const serialized = JSON.stringify(await call());

      expect(serialized).not.toContain("not valid for candidate");
      expect(serialized).not.toContain("100007164");
      expect(serialized).not.toContain("Max Mustermann");
      expect(serialized).not.toContain(API_KEY);
      expect(serialized).not.toContain("Bearer");
      expect(serialized).not.toContain("authorization");
    });

    test("invalid JSON -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse("{not json", "application/problem+json")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test("non-JSON Content-Type -> the same existing error, no problem, body never parsed", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "text/plain")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test("missing Content-Type -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), null)));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test("a JSON body that is not an object (array) -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify([PROBLEM]), "application/json")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test("an oversized body (> 16 KB) -> the same existing error, no problem", async () => {
      const oversized = JSON.stringify({ ...PROBLEM, padding: "x".repeat(20 * 1024) });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(oversized, "application/problem+json")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test("a stalled body -> gives up after the diagnostic read timeout with the same existing error, no problem", async () => {
      vi.useFakeTimers();
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":400,'));
          // never closes
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(stalled, { status: 400, headers: { "content-type": "application/problem+json" } })),
      );

      const pending = call();
      await vi.advanceTimersByTimeAsync(2_001);
      const result = await pending;

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test("a response object without headers/body (legacy mock shape) -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(400, PROBLEM)));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
    });

    test.each([
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "not_found"],
      [409, "unexpected_status"],
    ])("status %i with a ProblemDetails body is unchanged — %s, no problem attached", async (status, code) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify({ ...PROBLEM, status }), "application/problem+json", status)));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code, status, ...TIMING } });
    });

    test.each([
      [429, "rate_limited"],
      [500, "server_error"],
      [502, "server_error"],
      [503, "server_error"],
      [504, "server_error"],
    ])("status %i (%s) keeps its code/status and gains the structured summary (no free-text title) and trace id", async (status, code) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify({ ...PROBLEM, status }), "application/problem+json", status)));

      const result = await call();

      expect(result).toStrictEqual({
        success: false,
        error: { code, status, problem: { ...withoutTitle(EXPECTED_SUMMARY), status }, traceId: PROBLEM.traceId, ...TIMING },
      });
      expect(JSON.stringify(result)).not.toContain(PROBLEM.title);
    });

    test.each([413, 415, 422])("status %i (definitive rejection) attaches the sanitized summary like 400", async (status) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify({ ...PROBLEM, status }), "application/problem+json", status)));

      const result = await call();

      expect(result).toEqual({ success: false, error: { code: "unexpected_status", status, problem: { ...EXPECTED_SUMMARY, status }, traceId: PROBLEM.traceId, ...TIMING } });
    });

    test("success is unchanged", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(7), "application/json", 201)));

      const result = await call();

      expect(result).toStrictEqual({ success: true, data: 7 });
    });

    test("the HTTP client itself never logs, even while summarizing a ProblemDetails", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

      await call();

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });
  });

  test("zvooveGet: a 400 ProblemDetails is unchanged — unexpected_status/400, never a problem summary", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

    const result = await zvooveGet("/temp-staffing-de/v1/candidates/100007164/contacts");

    expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
  });

  test("zvoovePut: a 400 ProblemDetails is unchanged — unexpected_status/400, never a problem summary", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/100007164", {});

    expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, ...TIMING } });
  });
});


describe("failure diagnostics — timing, Retry-After and trace identifiers", () => {
  let envSnapshot: NodeJS.ProcessEnv;
  const API_KEY = "test-only-fake-key-value";

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.ZVOOVE_API_KEY = API_KEY;
  });

  afterEach(() => {
    process.env = envSnapshot;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const responseWith = (status: number, headers: Record<string, string>, body = "", contentType?: string) =>
    new Response(body, { status, headers: { ...(contentType ? { "content-type": contentType } : {}), ...headers } });

  const GET = () => zvooveGet("/temp-staffing-de/v3/candidates/100007136");

  test("a timeout reports how long it ran and the timeout that bound it", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })),
    );

    const pending = GET();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await pending).toStrictEqual({ success: false, error: { code: "timeout", durationMs: 10_000, timeoutMs: 10_000 } });
  });

  test("a network error carries timing but no status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await GET();

    expect(result).toStrictEqual({ success: false, error: { code: "network_error", durationMs: expect.any(Number), timeoutMs: 10_000 } });
  });

  test.each([[429, "rate_limited"], [500, "server_error"], [502, "server_error"], [503, "server_error"], [504, "server_error"]] as const)(
    "HTTP %i on a GET keeps code/status and adds timing, Retry-After and a header trace id",
    async (status, code) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(status, { "retry-after": "30", "x-request-id": "req-abc_123" })));

      const result = await GET();

      expect(result).toStrictEqual({
        success: false,
        error: { code, status, retryAfterSec: 30, traceId: "req-abc_123", durationMs: expect.any(Number), timeoutMs: 10_000 },
      });
    },
  );

  test("a 5xx GET with a ProblemDetails body gains the sanitized summary and its trace id; the detail text never appears", async () => {
    const body = JSON.stringify({ title: "Gateway Timeout", status: 504, detail: "Candidate Max Mustermann 100007136", traceId: "00-aaaa-bbbb-01" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(504, {}, body, "application/problem+json")));

    const result = await GET();

    expect(result).toMatchObject({ error: { code: "server_error", status: 504, traceId: "00-aaaa-bbbb-01", problem: { detailPresent: true } } });
    expect(JSON.stringify(result)).not.toContain("Gateway Timeout");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Mustermann");
    expect(serialized).not.toContain("100007136");
  });

  test("a GET 400 body is still never read (unchanged contract)", async () => {
    const body = JSON.stringify({ title: "Bad", status: 400 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(400, {}, body, "application/problem+json")));

    expect(await GET()).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400, durationMs: expect.any(Number), timeoutMs: 10_000 } });
  });

  test("the response header trace id wins over the body's", async () => {
    const body = JSON.stringify({ status: 503, traceId: "body-trace" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(503, { "x-correlation-id": "header-trace" }, body, "application/json")));

    expect(await GET()).toMatchObject({ error: { traceId: "header-trace" } });
  });

  test("a W3C traceparent header contributes its 32-hex trace id only", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(500, { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" })));

    expect(await GET()).toMatchObject({ error: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736" } });
  });

  test.each([
    ["unsafe characters", "id with spaces & <script>"],
    ["too long", "a".repeat(129)],
    ["an email address", "max@example.com"],
  ])("a trace header with %s is dropped", async (_label, value) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(500, { "x-request-id": value })));

    const result = await GET();

    expect(result).not.toHaveProperty("error.traceId");
  });

  test.each([
    ["120", 120],
    ["0", 0],
    ["999999999", 86_400],
    ["-5", undefined],
    ["soon", undefined],
    ["", undefined],
  ])("Retry-After %j is read as %s seconds", async (value, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(429, { "retry-after": value })));

    const result = await GET();

    if (expected === undefined) {
      expect(result).not.toHaveProperty("error.retryAfterSec");
    } else {
      expect(result).toMatchObject({ error: { retryAfterSec: expected } });
    }
  });

  test("a Retry-After HTTP-date becomes the remaining whole seconds, never negative", async () => {
    const future = new Date(Date.now() + 45_000).toUTCString();
    const past = new Date(Date.now() - 60_000).toUTCString();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(responseWith(429, { "retry-after": future })).mockResolvedValueOnce(responseWith(429, { "retry-after": past })));

    const first = (await GET()) as { error: { retryAfterSec: number } };
    const second = (await GET()) as { error: { retryAfterSec: number } };

    expect(first.error.retryAfterSec).toBeGreaterThanOrEqual(43);
    expect(first.error.retryAfterSec).toBeLessThanOrEqual(46);
    expect(second.error.retryAfterSec).toBe(0);
  });

  test("Retry-After is only recorded: a 429 is still exactly one fetch, no wait, no retry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(responseWith(429, { "retry-after": "60" }));
    vi.stubGlobal("fetch", fetchMock);
    const started = Date.now();

    await GET();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("an upload timeout reports the size-scaled timeout that bound it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new Error("aborted"), { name: "AbortError" })));

    const result = await zvoovePostMultipart("/x", {}, { buffer: Buffer.alloc(3 * 1_048_576), filename: "f.pdf", mimeType: "application/pdf" }, "File");

    expect(result).toMatchObject({ success: false, error: { code: "timeout", timeoutMs: 25_000 } });
  });

  test("a binary read-back failure carries the status, timing and the caller's timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(504, { "retry-after": "5" })));

    const result = await zvooveGetBinary("/temp-staffing-de/v1/documents/1/2/content", { timeoutMs: 33_000 });

    expect(result).toStrictEqual({
      success: false,
      error: { code: "server_error", status: 504, retryAfterSec: 5, durationMs: expect.any(Number), timeoutMs: 33_000 },
    });
  });

  test("a 504 with a title naming a person: the title never reaches the error, structured fields stay", async () => {
    const body = JSON.stringify({ title: "Max Mustermann konnte nicht geladen werden", status: 504, traceId: "t-9" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(504, {}, body, "application/problem+json")));

    const result = await GET();

    expect(result).toMatchObject({ error: { code: "server_error", status: 504, traceId: "t-9", problem: { status: 504, detailPresent: false } } });
    expect(result).not.toHaveProperty("error.problem.title");
    expect(JSON.stringify(result)).not.toContain("Mustermann");
  });

  test("a 400 write rejection keeps its title (unchanged contract)", async () => {
    const body = JSON.stringify({ title: "One or more validation errors occurred.", status: 400 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(400, {}, body, "application/problem+json")));

    const result = await zvoovePostJson("/x", {});

    expect(result).toMatchObject({ error: { problem: { title: "One or more validation errors occurred." } } });
  });

  test.each([
    ["zvooveGet", () => zvooveGet("/temp-staffing-de/v3/candidates/100007136")],
    ["zvoovePostJson", () => zvoovePostJson("/x", {})],
    ["zvoovePostMultipart", () => zvoovePostMultipart("/x", {}, { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" }, "File")],
    ["zvooveGetBinary", () => zvooveGetBinary("/temp-staffing-de/v1/documents/1/2/content")],
  ])("%s: an HTTP 504 with a stalled JSON error body gives up after the 2 s diagnostic read, classification unchanged", async (_name, call) => {
    vi.useFakeTimers();
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"title":"Gateway Timeout","status":504,'));
        // never closes
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(stalled, { status: 504, headers: { "content-type": "application/problem+json", "retry-after": "9" } })),
    );

    let settled = false;
    const pending = call().then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false); // still inside the bounded read
    await vi.advanceTimersByTimeAsync(2);
    const result = await pending;

    expect(settled).toBe(true);
    expect(cancelled).toBe(true); // the stalled reader is released
    expect(result).toStrictEqual({
      success: false,
      error: { code: "server_error", status: 504, retryAfterSec: 9, durationMs: expect.any(Number), timeoutMs: expect.any(Number) },
    });
    expect(result).not.toHaveProperty("error.problem");
  });

  test("no credential, header value or raw body reaches the returned error", async () => {
    const body = JSON.stringify({ title: "Boom", status: 500, detail: "secret detail text", traceId: "t-1" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseWith(500, { authorization: `Bearer ${API_KEY}`, "set-cookie": "sid=abc" }, body, "application/json")));

    const serialized = JSON.stringify(await GET());

    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toContain("Bearer");
    expect(serialized).not.toContain("sid=abc");
    expect(serialized).not.toContain("secret detail text");
  });
});
