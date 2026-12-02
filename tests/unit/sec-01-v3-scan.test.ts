// @vitest-environment node
import { describe, expect, test, vi } from "vitest";
import { scan } from "../../scripts/sec-01-v3/scan-stored-uploads.mjs";
import { tinyPngFixture } from "../helpers/storage";

type Row = { id: string; document_type: string; storage_path: string; original_filename: string; mime_type: string; file_size: number; status: string };

function fakeSupabase(rows: Row[], objects: Record<string, Uint8Array | undefined>) {
  const calls = { writes: 0, downloads: [] as string[], filters: [] as string[] };
  const builder = (data: Row[]) => {
    let rest = data;
    let max = Infinity;
    const api = {
      select: () => api,
      order: () => api,
      limit: (n: number) => ((max = n), api),
      gt: (_c: string, v: string) => ((calls.filters.push("gt"), (rest = rest.filter((r) => r.id > v))), api),
      neq: () => ((calls.filters.push("neq"), (rest = rest.filter((r) => r.status !== "superseded"))), api),
      then: (resolve: (v: unknown) => void) => resolve({ data: rest.slice(0, max), error: null }),
    };
    return api;
  };
  return {
    calls,
    client: {
      from: () => builder(rows),
      storage: {
        from: () => ({
          download: async (path: string) => {
            calls.downloads.push(path);
            const bytes = objects[path];
            return bytes ? { data: new Blob([bytes as BlobPart]), error: null } : { data: null, error: { message: "not found" } };
          },
        }),
      },
    },
  };
}

const png = tinyPngFixture().bytes;
const row = (id: string, over: Partial<Row> = {}): Row => ({
  id,
  document_type: "school_certificate",
  storage_path: `applicants/secret-applicant/${id}.png`,
  original_filename: "Max Mustermann Zeugnis.png",
  mime_type: "image/png",
  file_size: png.byteLength,
  status: "uploaded",
  ...over,
});

describe("stored-upload scan", () => {
  const sleep = vi.fn(async () => {});

  test("dry run downloads nothing", async () => {
    const { client, calls } = fakeSupabase([row("1"), row("2")], {});
    const { report } = await scan(client, { sleep });
    expect(calls.downloads).toEqual([]);
    expect(report).toMatchObject({ rowsInBatch: 2, downloaded: 0 });
  });

  test("aggregates verdicts and reasons without any identifying value", async () => {
    const rows = [
      row("1"),
      row("2", { mime_type: "application/pdf", original_filename: "../x.exe", file_size: 12 }),
      row("3", { original_filename: "gone.png" }),
      row("4", { mime_type: "image/png", file_size: 5 }),
    ];
    const objects = { [rows[0].storage_path]: png, [rows[1].storage_path]: Buffer.from("MZ-not-a-pdf"), [rows[3].storage_path]: png };
    const { client } = fakeSupabase(rows, objects);

    const { report } = await scan(client, { download: true, sleep });

    expect(report).toMatchObject({
      downloaded: 3,
      objectMissingOrUnreadable: 1,
      sizeMismatch: 1,
      unsafeStoredFilename: 1,
      verdicts: { ok: 2, rejected: 1 },
      rejectionReasons: { type_mismatch: 1 },
      byDocumentTypeRejected: { school_certificate: 1 },
    });
    const output = JSON.stringify(report);
    expect(output).not.toMatch(/secret-applicant|Mustermann|\.exe|applicants\//);
  });

  test("is bounded: row limit, byte budget, resumable cursor, one pause per object", async () => {
    const rows = ["a", "b", "c", "d"].map((id) => row(id));
    const objects = Object.fromEntries(rows.map((r) => [r.storage_path, png]));
    const { client, calls } = fakeSupabase(rows, objects);

    const first = await scan(client, { download: true, limit: 2, sleep });
    expect(first.report.downloaded).toBe(2);
    expect(first.done).toBe(false);
    const second = await scan(client, { download: true, limit: 2, cursor: first.cursor, sleep });
    expect(second.report.downloaded).toBe(2);
    expect(calls.downloads).toHaveLength(4);

    const budget = await scan(client, { download: true, maxBytesPerRun: png.byteLength + 1, sleep });
    expect(budget.report).toMatchObject({ downloaded: 1, stoppedEarlyByByteBudget: true });
    expect(budget.done).toBe(false);
    expect(budget.cursor).toBe("a"); // resumes at "b"
  });

  test("files above the per-file limit are counted, never downloaded", async () => {
    const big = row("1", { file_size: 11 * 1024 * 1024 });
    const { client, calls } = fakeSupabase([big], {});
    const { report } = await scan(client, { download: true, sleep });
    expect(calls.downloads).toEqual([]);
    expect(report.skippedOversize).toBe(1);
  });

  test("never writes: the client offers no write path and superseded rows are skipped by default", async () => {
    const { client, calls } = fakeSupabase([row("1"), row("2", { status: "superseded" })], {});
    const { report } = await scan(client, { sleep });
    expect(report.rowsInBatch).toBe(1);
    expect(Object.keys(client)).toEqual(["from", "storage"]);
    expect(calls.writes).toBe(0);
  });
});
