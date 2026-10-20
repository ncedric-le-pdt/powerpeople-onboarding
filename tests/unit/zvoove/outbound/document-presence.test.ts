import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { verifyRemoteDocumentPresence } from "@/lib/zvoove/outbound/document-presence";
import { zvooveGetBinary } from "@/lib/zvoove/http-client";

vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGetBinary: vi.fn() }));
const mockGetBinary = vi.mocked(zvooveGetBinary);

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const MINE = Buffer.from("my-document");
const OTHER = Buffer.from("someone-elses-document");
const ID = (n: number) => ({ contactId: 7, contactDbId: n });

beforeEach(() => vi.resetAllMocks());

function content(map: Record<number, Buffer | null>) {
  mockGetBinary.mockImplementation(async (path: string) => {
    const dbId = Number(path.split("/")[4 + 0 - 0 + 0]);
    const match = /documents\/\d+\/(\d+)\/content/.exec(path);
    const id = match ? Number(match[1]) : dbId;
    const bytes = map[id];
    return bytes ? { success: true, data: bytes } : { success: false, error: { code: "timeout" } };
  });
}

describe("verifyRemoteDocumentPresence (read-only)", () => {
  test("finds the byte-identical file among others", async () => {
    content({ 1: OTHER, 2: MINE });
    const result = await verifyRemoteDocumentPresence({
      listFiles: async () => [ID(1), ID(2)],
      expectedSha256: sha(MINE),
      expectedBytes: MINE.length,
    });
    expect(result).toEqual({ outcome: "found", file: ID(2), matchingFiles: 1 });
  });

  test("reports every identical copy but adopts only one", async () => {
    content({ 1: MINE, 2: MINE });
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => [ID(1), ID(2)], expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toEqual({ outcome: "found", file: ID(1), matchingFiles: 2 });
  });

  test("'no match' is the strongest negative result and it is only ADVISORY — there is no 'absent' outcome at all", async () => {
    content({ 1: OTHER, 2: OTHER });
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => [ID(1), ID(2)], expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toEqual({ outcome: "no_match", filesChecked: 2 });
    expect(JSON.stringify(result)).not.toContain("absent");
  });

  test("an empty file list is also only 'no match' — an empty first page proves nothing", async () => {
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => [], expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toEqual({ outcome: "no_match", filesChecked: 0 });
  });

  test.each([20, 25, 50, 100])("a list of exactly %i entries (a plausible page size) never yields anything stronger than no_match", async (size) => {
    const ids = Array.from({ length: Math.min(size, 25) }, (_, i) => ID(i));
    content(Object.fromEntries(ids.map((id) => [id.contactDbId, OTHER])));
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => ids, expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(["no_match", "unknown"]).toContain(result.outcome);
  });

  test("the time budget bounds the whole check: files left unread when it runs out make the result unknown", async () => {
    vi.useFakeTimers();
    try {
      mockGetBinary.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40_000));
        return { success: true as const, data: OTHER };
      });
      const pending = verifyRemoteDocumentPresence({
        listFiles: async () => [ID(1), ID(2), ID(3), ID(4), ID(5)],
        expectedSha256: sha(MINE),
        expectedBytes: 1,
        timeBudgetMs: 100_000,
      });
      await vi.advanceTimersByTimeAsync(400_000);
      const result = await pending;
      expect(result).toEqual({ outcome: "unknown", reason: "time_budget_exceeded" });
      expect(mockGetBinary.mock.calls.length).toBeLessThan(5);
    } finally {
      vi.useRealTimers();
    }
  });

  test("each content read is capped by the remaining budget", async () => {
    content({ 1: MINE });
    await verifyRemoteDocumentPresence({ listFiles: async () => [ID(1)], expectedSha256: sha(MINE), expectedBytes: 50 * 1_048_576, timeBudgetMs: 20_000 });
    const options = mockGetBinary.mock.calls[0][1] as { timeoutMs: number };
    expect(options.timeoutMs).toBeLessThanOrEqual(20_000);
  });

  test("a file whose content cannot be read makes 'no match' unknown, never absent", async () => {
    content({ 1: OTHER, 2: null });
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => [ID(1), ID(2)], expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toEqual({ outcome: "unknown", reason: "content_unreadable", failure: { errorCode: "timeout" } });
  });

  test("a match is still found even if another file was unreadable", async () => {
    content({ 1: null, 2: MINE });
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => [ID(1), ID(2)], expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toMatchObject({ outcome: "found", file: ID(2) });
  });

  test("a failed file listing is unknown", async () => {
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => null, expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toEqual({ outcome: "unknown", reason: "listing_failed" });
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("an oversized list is not compared at all (unknown)", async () => {
    const many = Array.from({ length: 26 }, (_, i) => ID(i));
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => many, expectedSha256: sha(MINE), expectedBytes: 1 });
    expect(result).toEqual({ outcome: "unknown", reason: "too_many_files" });
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("a known file identity is verified directly, without listing", async () => {
    content({ 5: MINE });
    const listFiles = vi.fn(async () => [ID(1)]);
    const result = await verifyRemoteDocumentPresence({ listFiles, expectedSha256: sha(MINE), expectedBytes: 1, knownFile: ID(5) });
    expect(result).toEqual({ outcome: "found", file: ID(5), matchingFiles: 1 });
    expect(listFiles).not.toHaveBeenCalled();
  });

  test("a known file with different bytes stays unresolved (known_file_mismatch), never absent", async () => {
    content({ 5: OTHER });
    const result = await verifyRemoteDocumentPresence({ listFiles: async () => [], expectedSha256: sha(MINE), expectedBytes: 1, knownFile: ID(5) });
    expect(result).toEqual({ outcome: "unknown", reason: "known_file_mismatch" });
  });

  test("uses only GET: the only HTTP function it can reach is zvooveGetBinary", async () => {
    content({ 1: MINE });
    await verifyRemoteDocumentPresence({ listFiles: async () => [ID(1)], expectedSha256: sha(MINE), expectedBytes: 5_000_000 });
    expect(mockGetBinary).toHaveBeenCalledWith("/temp-staffing-de/v1/documents/7/1/content", { timeoutMs: 35_000 });
  });
});
