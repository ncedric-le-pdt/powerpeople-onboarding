import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart, zvoovePut } from "@/lib/zvoove/http-client";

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

    expect(result).toEqual({ success: false, error: { code, status } });
  });

  test("a timeout (AbortError) normalizes to timeout, not network_error", async () => {
    const abortError = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: false, error: { code: "timeout" } });
  });

  test("a network-level failure normalizes to network_error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/300006125", { firstName: "Jasin" });

    expect(result).toEqual({ success: false, error: { code: "network_error" } });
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

    expect(result).toEqual({ success: false, error: { code: "timeout" } });
  });

  test("a network-level failure normalizes to network_error — also an ambiguous-write signal", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));

    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", []);

    expect(result).toEqual({ success: false, error: { code: "network_error" } });
  });

  test("a definitive 400 normalizes to unexpected_status, never ambiguous", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(400, { message: "bad request" })));

    const result = await zvoovePostJson("/temp-staffing-de/v1/candidates/100007136/contacts", []);

    expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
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

    expect(result).toEqual({ success: false, error: { code: "timeout" } });
  });

  test("a definitive 400 normalizes to unexpected_status — a clean, safely-retryable failure, never ambiguous", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(400, { message: "bad request" })));

    const result = await zvoovePostMultipart(
      "/temp-staffing-de/v2/candidates/100007136/contacts/files",
      {},
      { buffer: Buffer.from("x"), filename: "f.pdf", mimeType: "application/pdf" },
      "File",
    );

    expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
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

    expect(result).toEqual({ success: false, error: { code: "not_found", status: 404 } });
  });

  test("a timeout normalizes to timeout", async () => {
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));

    const result = await zvooveGetBinary("/temp-staffing-de/v1/documents/5/0/content");

    expect(result).toEqual({ success: false, error: { code: "timeout" } });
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

      expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400, problem: EXPECTED_SUMMARY } });
    });

    test("400 application/problem+json attaches the sanitized summary likewise", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

      const result = await call();

      expect(result).toEqual({ success: false, error: { code: "unexpected_status", status: 400, problem: EXPECTED_SUMMARY } });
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

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
    });

    test("non-JSON Content-Type -> the same existing error, no problem, body never parsed", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "text/plain")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
    });

    test("missing Content-Type -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), null)));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
    });

    test("a JSON body that is not an object (array) -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify([PROBLEM]), "application/json")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
    });

    test("an oversized body (> 16 KB) -> the same existing error, no problem", async () => {
      const oversized = JSON.stringify({ ...PROBLEM, padding: "x".repeat(20 * 1024) });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(oversized, "application/problem+json")));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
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

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
    });

    test("a response object without headers/body (legacy mock shape) -> the same existing error, no problem", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(400, PROBLEM)));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
    });

    test.each([
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "not_found"],
      [429, "rate_limited"],
      [500, "server_error"],
      [409, "unexpected_status"],
    ])("status %i with a ProblemDetails body is unchanged — %s, no problem attached (definitive rejections 400/413/415/422 only)", async (status, code) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify({ ...PROBLEM, status }), "application/problem+json", status)));

      const result = await call();

      expect(result).toStrictEqual({ success: false, error: { code, status } });
    });

    test.each([413, 415, 422])("status %i (definitive rejection) attaches the sanitized summary like 400", async (status) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify({ ...PROBLEM, status }), "application/problem+json", status)));

      const result = await call();

      expect(result).toEqual({ success: false, error: { code: "unexpected_status", status, problem: { ...EXPECTED_SUMMARY, status } } });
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

    expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
  });

  test("zvoovePut: a 400 ProblemDetails is unchanged — unexpected_status/400, never a problem summary", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(problemResponse(JSON.stringify(PROBLEM), "application/problem+json")));

    const result = await zvoovePut("/temp-staffing-de/v5/candidates/100007164", {});

    expect(result).toStrictEqual({ success: false, error: { code: "unexpected_status", status: 400 } });
  });
});
