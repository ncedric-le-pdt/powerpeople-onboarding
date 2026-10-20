import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { zvooveGetBinary, zvoovePostMultipart } from "@/lib/zvoove/http-client";

vi.mock("server-only", () => ({}));

// Every failed call now also carries how long it ran and the timeout that bound it.
const TIMING = { durationMs: expect.any(Number), timeoutMs: expect.any(Number) };

// A fetch that never answers and rejects with AbortError when its signal fires.
function hangingFetch() {
  return vi.fn((_url: string, init: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  });
}

const PATH = "/temp-staffing-de/v2/candidates/100007136/contacts/files";

describe("document transfer timeouts", () => {
  beforeEach(() => {
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function settled(promise: Promise<unknown>, ms: number): Promise<{ done: boolean; value?: unknown }> {
    let done = false;
    let value: unknown;
    void promise.then((v) => {
      done = true;
      value = v;
    });
    await vi.advanceTimersByTimeAsync(ms);
    return { done, value };
  }

  test("a small upload still times out after 10 s", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const upload = zvoovePostMultipart(PATH, {}, { buffer: Buffer.alloc(1000), filename: "f.pdf", mimeType: "application/pdf" }, "File");

    const state = await settled(upload, 10_001);

    expect(state.done).toBe(true);
    expect(state.value).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });

  test("a 3 MiB upload is NOT aborted at 10 s, but times out at 25 s", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const upload = zvoovePostMultipart(PATH, {}, { buffer: Buffer.alloc(3 * 1_048_576), filename: "f.pdf", mimeType: "application/pdf" }, "File");

    expect((await settled(upload, 10_001)).done).toBe(false);
    const state = await settled(upload, 15_000);

    expect(state.done).toBe(true);
    expect(state.value).toEqual({ success: false, error: { code: "timeout", ...TIMING } });
  });

  test("the read-back honours an explicit timeout and defaults to 10 s", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const defaulted = zvooveGetBinary("/temp-staffing-de/v1/documents/1/2/content");
    expect((await settled(defaulted, 10_001)).done).toBe(true);

    const extended = zvooveGetBinary("/temp-staffing-de/v1/documents/1/2/content", { timeoutMs: 60_000 });
    expect((await settled(extended, 30_000)).done).toBe(false);
    expect((await settled(extended, 31_000)).done).toBe(true);
  });
});
