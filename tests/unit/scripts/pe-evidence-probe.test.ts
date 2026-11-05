import { describe, expect, test, vi } from "vitest";
import { runProbe, BASE_URL } from "../../../scripts/zvoove/pe-evidence-probe.mjs";

const KEY = "secret-key-value-123";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Probe = { exitCode: number; lines: string[] };
const run = (kind: string, id: string, fetchImpl: typeof fetch): Promise<Probe> => runProbe({ kind, id, apiKey: KEY, fetchImpl });
const printed = (r: Probe) => r.lines.join("\n");

describe("pe-evidence-probe", () => {
  test("candidate: tallies Kontakt type codes and reports PE, printing no subjects or ids", async () => {
    const fetchImpl = vi.fn(async () =>
      json([
        { id: 11, contactTypeId: "AE", subject: "Max Mustermann Aufenthalt" },
        { id: 12, contactTypeId: "AE", subject: "x" },
        { id: 13, contactTypeId: "PE", subject: "Einreichungsnachweis" },
        { id: 14, contactTypeId: "Hans Meier privat", subject: "x" },
      ]),
    );
    const r = await run("candidate", "4711", fetchImpl as unknown as typeof fetch);
    expect(r.exitCode).toBe(0);
    expect(printed(r)).toContain('contact_type_tally: {"AE":2,"PE":1,"(other)":1}');
    expect(printed(r)).toContain("has_PE_kontakt: true");
    for (const secret of ["Mustermann", "Einreichungsnachweis", "Hans", "4711", KEY]) expect(printed(r)).not.toContain(secret);
  });

  test("candidate without a PE Kontakt reports false", async () => {
    const r = await run("candidate", "1", (async () => json([{ id: 1, contactTypeId: "GB" }])) as unknown as typeof fetch);
    expect(printed(r)).toContain("has_PE_kontakt: false");
  });

  test("employee: reads the paged response and prints field names only", async () => {
    const r = await run(
      "employee",
      "99",
      (async () => json({ data: [{ contactId: 1, contactDbId: 2, fileName: "Pass_Mustermann.pdf", "weird key!": 1 }], totalCount: 1 })) as unknown as typeof fetch,
    );
    expect(r.exitCode).toBe(0);
    expect(printed(r)).toContain("item_count: 1");
    expect(printed(r)).toContain('document_field_names: ["contactDbId","contactId","fileName"]');
    expect(printed(r)).not.toContain("Mustermann");
    expect(printed(r)).not.toContain("weird");
  });

  test("makes exactly one GET to the production base URL with the Bearer scheme, no body, no redirects", async () => {
    const fetchImpl = vi.fn(async () => json([]));
    await run("candidate", "5", fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/temp-staffing-de/v1/candidates/5/contacts`);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    await run("employee", "6", fetchImpl as unknown as typeof fetch);
    expect((fetchImpl.mock.calls[1] as unknown as [string])[0]).toBe(`${BASE_URL}/temp-staffing-de/v5/employees/6/documents`);
  });

  test("authentication failure is reported by code, never echoing the response", async () => {
    for (const status of [401, 403]) {
      const r = await run("candidate", "1", (async () => json({ detail: `bad key ${KEY}` }, status)) as unknown as typeof fetch);
      expect(r.exitCode).toBe(1);
      expect(printed(r)).toContain("result: authentication_failed");
      expect(printed(r)).not.toContain(KEY);
    }
  });

  test("not found and other statuses are reported by code", async () => {
    expect(printed(await run("employee", "1", (async () => json({}, 404)) as unknown as typeof fetch))).toContain("result: not_found");
    expect(printed(await run("employee", "1", (async () => json({}, 500)) as unknown as typeof fetch))).toContain("result: unexpected_status");
  });

  test("unexpected response bodies are rejected without printing them", async () => {
    const cases: [string, unknown][] = [
      ["candidate", { not: "an array" }],
      ["candidate", ["a string item"]],
      ["employee", [{ id: 1 }]],
      ["employee", { data: "nope" }],
    ];
    for (const [kind, body] of cases) {
      const r = await run(kind, "1", (async () => json(body)) as unknown as typeof fetch);
      expect(r.exitCode).toBe(1);
      expect(printed(r)).toContain("result: unexpected_response");
      expect(printed(r)).not.toContain("a string item");
    }
    const notJson = await run("candidate", "1", (async () => new Response("<html>secret</html>", { status: 200 })) as unknown as typeof fetch);
    expect(printed(notJson)).toContain("result: unexpected_response");
    expect(printed(notJson)).not.toContain("secret");
  });

  test("a network error and a timeout are reported by code, never the error text", async () => {
    const net = await run("candidate", "1", (async () => {
      throw new Error(`connect failed for ${KEY}`);
    }) as unknown as typeof fetch);
    expect(printed(net)).toBe("result: network_error");

    const timeout = await run("candidate", "1", (async () => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }) as unknown as typeof fetch);
    expect(printed(timeout)).toBe("result: timeout");
  });

  test("bad arguments or a missing key make no request", async () => {
    const fetchImpl = vi.fn();
    for (const [kind, id, apiKey] of [["candidate", "abc", KEY], ["candidate", "../1", KEY], ["delete", "1", KEY], ["candidate", "1", undefined]] as const) {
      const r = await runProbe({ kind, id, apiKey, fetchImpl });
      expect(r.exitCode).toBe(2);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
