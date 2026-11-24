import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import { reconcileAmbiguousWrite, type ReconciliationSummary } from "@/lib/zvoove/outbound/ambiguous-write";
import { verifyRemoteDocumentPresence } from "@/lib/zvoove/outbound/document-presence";
import { logPresenceUnknown } from "@/lib/zvoove/outbound/diagnostic-log";
import { correlationFields, failureFields } from "@/lib/zvoove/failure-fields";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart } from "@/lib/zvoove/http-client";

vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: vi.fn(),
  zvooveGetBinary: vi.fn(),
  zvoovePostJson: vi.fn(),
  zvoovePostMultipart: vi.fn(),
}));

const mockGet = vi.mocked(zvooveGet);
const mockGetBinary = vi.mocked(zvooveGetBinary);
const mockPostJson = vi.mocked(zvoovePostJson);
const mockPostMultipart = vi.mocked(zvoovePostMultipart);

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const CANDIDATE_ID = "100007136";
const BYTES = Buffer.from("synthetic-document-bytes");
const CHECKSUM = sha256(BYTES);
const FILENAME = "Max-Mustermann-Reisepass.pdf";
const ATTEMPT_ID = "22222222-2222-2222-2222-222222222222";
const CORRELATION = { attemptId: ATTEMPT_ID, documentType: "identity_document", unit: 2 };
const FILE = {
  candidateResourceId: CANDIDATE_ID,
  kontaktType: "AE" as const,
  fileBuffer: BYTES,
  filename: FILENAME,
  mimeType: "application/pdf",
  expectedSha256: CHECKSUM,
  correlation: CORRELATION,
};

const ok = (data: unknown) => ({ success: true as const, data });
const contacts = ok([{ id: 5, contactTypeId: "AE" }]);
const files = (...ids: number[]) => ok(ids.map((id) => ({ contactId: 7, contactDbId: id })));
const fail = (error: Record<string, unknown>) => ({ success: false as const, error }) as never;

const ERR_504 = { code: "server_error", status: 504, durationMs: 31_204, timeoutMs: 60_000, traceId: "trace-504" };
const ERR_429 = { code: "rate_limited", status: 429, durationMs: 80, timeoutMs: 10_000, retryAfterSec: 30 };

let errorSpy: ReturnType<typeof vi.spyOn>;

function events(name: string): Record<string, unknown>[] {
  return (errorSpy.mock.calls as unknown[][]).filter((c) => c[0] === name).map((c) => c[1] as Record<string, unknown>);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  process.env.ZVOOVE_CONTACT_OPERATOR_ID = "SYS";
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  errorSpy.mockRestore();
});

async function run<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

function expectNothingSensitive() {
  const serialized = JSON.stringify(errorSpy.mock.calls);
  for (const forbidden of [CANDIDATE_ID, FILENAME, "Mustermann", CHECKSUM, "Bearer", "synthetic-document-bytes"]) {
    expect(serialized).not.toContain(forbidden);
  }
}

describe("failureFields / correlationFields", () => {
  test("keeps only validated primitives and the sanitized problem summary", () => {
    const fields = failureFields({
      code: "rate_limited",
      status: 429,
      durationMs: 12,
      timeoutMs: 10_000,
      retryAfterSec: 30,
      traceId: "abc-123",
      problem: { detailPresent: false },
      // anything else on the object must be dropped
      authorization: "Bearer secret",
    } as never);
    expect(fields).toStrictEqual({
      errorCode: "rate_limited",
      httpStatus: 429,
      durationMs: 12,
      timeoutMs: 10_000,
      retryAfterSec: 30,
      traceId: "abc-123",
      problem: { detailPresent: false },
    });
  });

  test.each([
    ["out-of-range status", { code: "server_error", status: 99_999 }, { errorCode: "server_error" }],
    ["negative duration", { code: "timeout", durationMs: -1 }, { errorCode: "timeout" }],
    ["fractional timeout", { code: "timeout", timeoutMs: 1.5 }, { errorCode: "timeout" }],
    ["unsafe trace id", { code: "server_error", traceId: "a b<c>" }, { errorCode: "server_error" }],
    ["email-shaped trace id", { code: "server_error", traceId: "max@example.com" }, { errorCode: "server_error" }],
    ["unknown code", { code: "something_new" }, { errorCode: "unknown" }],
  ])("drops %s", (_label, error, expected) => {
    expect(failureFields(error as never)).toStrictEqual(expected);
  });

  test("never throws on a hostile error object", () => {
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error("boom");
        },
      },
    );
    expect(failureFields(hostile as never)).toStrictEqual({ errorCode: "unknown" });
  });

  test("correlation: attempt id must be a UUID, document type a closed slug, unit a small integer", () => {
    expect(correlationFields(CORRELATION)).toStrictEqual({ correlationId: ATTEMPT_ID, documentType: "identity_document", unit: 2 });
    expect(correlationFields({ attemptId: "max.mustermann@example.com", documentType: "Max Mustermann", unit: -3 })).toStrictEqual({
      correlationId: null,
    });
    expect(correlationFields(undefined)).toStrictEqual({ correlationId: null });
  });
});

describe("reconcileAmbiguousWrite — onSummary", () => {
  type Item = { id: number };
  const BEFORE: Item[] = [{ id: 1 }];
  const base = { before: BEFORE, keyOf: (i: Item) => String(i.id), identityOf: (i: Item) => i.id, delayMs: 1 };

  async function summaryOf(input: Partial<Parameters<typeof reconcileAmbiguousWrite<Item, number>>[0]>) {
    const summaries: ReconciliationSummary[] = [];
    const pending = reconcileAmbiguousWrite<Item, number>({
      ...base,
      listCurrent: async () => [...BEFORE],
      verify: async () => true,
      ...input,
      onSummary: (s) => summaries.push(s),
    });
    await vi.runAllTimersAsync();
    return { result: await pending, summaries };
  }

  test("confirmed", async () => {
    const { result, summaries } = await summaryOf({ listCurrent: async () => [...BEFORE, { id: 2 }] });
    expect(result).toEqual({ outcome: "success", identity: 2 });
    expect(summaries).toEqual([{ outcome: "confirmed", rechecksUsed: 0, newItemCount: 1 }]);
  });

  test("relist_failed, on the first list", async () => {
    const { result, summaries } = await summaryOf({ listCurrent: async () => null });
    expect(result).toEqual({ outcome: "reconciliation_required" });
    expect(summaries).toEqual([{ outcome: "unresolved", reason: "relist_failed", rechecksUsed: 0, newItemCount: 0 }]);
  });

  test("relist_failed after earlier rechecks counts them", async () => {
    let calls = 0;
    const { summaries } = await summaryOf({ listCurrent: async () => (++calls < 3 ? [...BEFORE] : null) });
    expect(summaries).toEqual([{ outcome: "unresolved", reason: "relist_failed", rechecksUsed: 2, newItemCount: 0 }]);
  });

  test("zero_new_after_rechecks", async () => {
    const listCurrent = vi.fn(async () => [...BEFORE]);
    const { result, summaries } = await summaryOf({ listCurrent });
    expect(result).toEqual({ outcome: "reconciliation_required" });
    expect(listCurrent).toHaveBeenCalledTimes(4);
    expect(summaries).toEqual([{ outcome: "unresolved", reason: "zero_new_after_rechecks", rechecksUsed: 3, newItemCount: 0 }]);
  });

  test("multiple_new", async () => {
    const verify = vi.fn();
    const { summaries } = await summaryOf({ listCurrent: async () => [...BEFORE, { id: 2 }, { id: 3 }], verify });
    expect(verify).not.toHaveBeenCalled();
    expect(summaries).toEqual([{ outcome: "unresolved", reason: "multiple_new", rechecksUsed: 0, newItemCount: 2 }]);
  });

  test("checksum_mismatch", async () => {
    const { summaries } = await summaryOf({ listCurrent: async () => [...BEFORE, { id: 2 }], verify: async () => false });
    expect(summaries).toEqual([{ outcome: "unresolved", reason: "checksum_mismatch", rechecksUsed: 0, newItemCount: 1 }]);
  });

  test("verify_unreadable", async () => {
    const { summaries } = await summaryOf({ listCurrent: async () => [...BEFORE, { id: 2 }], verify: async () => null });
    expect(summaries).toEqual([{ outcome: "unresolved", reason: "verify_unreadable", rechecksUsed: 0, newItemCount: 1 }]);
  });

  test("a throwing onSummary cannot change the result", async () => {
    const result = await reconcileAmbiguousWrite<Item, number>({
      ...base,
      listCurrent: async () => [...BEFORE, { id: 2 }],
      verify: async () => true,
      onSummary: () => {
        throw new Error("logging broke");
      },
    });
    expect(result).toEqual({ outcome: "success", identity: 2 });
  });
});

describe("candidate adapter — ambiguous upload diagnostics (outcomes and call counts unchanged)", () => {
  function arrange(options: { upload: unknown; relist: unknown[] }) {
    mockGet.mockResolvedValueOnce(contacts).mockResolvedValueOnce(files(1)); // lookup + files before the upload
    mockPostMultipart.mockResolvedValue(options.upload as never);
    for (const relist of options.relist) mockGet.mockResolvedValueOnce(relist as never);
    mockGet.mockResolvedValue(files(1)); // any further list
  }

  test("HTTP 504 upload, then a re-list answered 429: reconciliation_required, with every cause visible", async () => {
    arrange({ upload: fail(ERR_504), relist: [fail(ERR_429)] });

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 504, failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1); // never a second upload
    expect(mockPostJson).not.toHaveBeenCalled();

    expect(events("zvoove_document_write_error")).toEqual([
      {
        stage: "candidate_contact_file_upload",
        route: "AE",
        errorCode: "server_error",
        httpStatus: 504,
        durationMs: 31_204,
        timeoutMs: 60_000,
        traceId: "trace-504",
        ambiguous: true,
        fileSizeBytes: BYTES.length,
        correlationId: ATTEMPT_ID,
        documentType: "identity_document",
        unit: 2,
      },
    ]);
    expect(events("zvoove_reconciliation_summary")).toEqual([
      {
        stage: "file_upload",
        route: "AE",
        triggerCode: "server_error",
        triggerHttpStatus: 504,
        outcome: "unresolved",
        reason: "relist_failed",
        rechecksUsed: 0,
        newItemCount: 0,
        listFailure: { errorCode: "rate_limited", httpStatus: 429, durationMs: 80, timeoutMs: 10_000, retryAfterSec: 30 },
        correlationId: ATTEMPT_ID,
        documentType: "identity_document",
        unit: 2,
      },
    ]);
    expect(events("zvoove_document_export_failure")).toHaveLength(1);
    expectNothingSensitive();
  });

  test("timeout upload, nothing new after all rechecks -> zero_new_after_rechecks", async () => {
    arrange({ upload: fail({ code: "timeout", durationMs: 60_000, timeoutMs: 60_000 }), relist: [] });

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: "reconciliation_required", errorCode: "timeout" });
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ reason: "zero_new_after_rechecks", rechecksUsed: 3, triggerCode: "timeout" });
    expect(events("zvoove_reconciliation_summary")[0]).not.toHaveProperty("triggerHttpStatus");
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("two new files -> multiple_new", async () => {
    arrange({ upload: fail(ERR_504), relist: [files(1, 2, 3)] });

    await run(exportDocumentToCandidate(FILE));

    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ reason: "multiple_new", newItemCount: 2 });
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("one new file with different content -> checksum_mismatch", async () => {
    arrange({ upload: fail(ERR_504), relist: [files(1, 2)] });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("someone else's file") });

    await run(exportDocumentToCandidate(FILE));

    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ reason: "checksum_mismatch", newItemCount: 1 });
    expect(events("zvoove_reconciliation_summary")[0]).not.toHaveProperty("verifyFailure");
  });

  test("one new file whose read-back is rate limited -> verify_unreadable with the underlying cause", async () => {
    arrange({ upload: fail(ERR_504), relist: [files(1, 2)] });
    mockGetBinary.mockResolvedValue(fail(ERR_429));

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: "reconciliation_required" });
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({
      reason: "verify_unreadable",
      verifyFailure: { errorCode: "rate_limited", httpStatus: 429, retryAfterSec: 30 },
    });
    expectNothingSensitive();
  });

  test("an ambiguous upload that reconciliation confirms is logged as confirmed, and the outcome is still success", async () => {
    arrange({ upload: fail(ERR_504), relist: [files(1, 2)] });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 7, zvooveContactDbId: 2 });
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ outcome: "confirmed", reason: null });
    expect(events("zvoove_document_write_error")).toHaveLength(1); // the 504 itself is still on record
    expect(events("zvoove_document_export_failure")).toHaveLength(0);
  });

  test.each([
    [429, "rate_limited", false],
    [500, "server_error", true],
    [502, "server_error", true],
    [503, "server_error", true],
    [504, "server_error", true],
  ])("HTTP %i on the upload: %s, ambiguous=%s, logged with its diagnostics", async (status, code, ambiguous) => {
    arrange({ upload: fail({ code, status, durationMs: 5, timeoutMs: 10_000, retryAfterSec: 7, traceId: `t-${status}` }), relist: [] });

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: ambiguous ? "reconciliation_required" : "failed", errorCode: code, errorHttpStatus: status });
    expect(events("zvoove_document_write_error")[0]).toMatchObject({ httpStatus: status, retryAfterSec: 7, traceId: `t-${status}`, ambiguous });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("a 400 keeps its established event name", async () => {
    arrange({ upload: fail({ code: "unexpected_status", status: 400 }), relist: [] });

    await run(exportDocumentToCandidate(FILE));

    expect(events("zvoove_document_write_rejected")).toHaveLength(1);
    expect(events("zvoove_document_write_error")).toHaveLength(0);
  });

  test("upload answered but the read-back is unreadable (504) -> logged as verify_unreadable, identity kept", async () => {
    mockGet.mockResolvedValueOnce(contacts).mockResolvedValueOnce(files(1));
    mockPostMultipart.mockResolvedValue(ok({ contactId: 7, contactDbId: 9 }) as never);
    mockGetBinary.mockResolvedValue(fail(ERR_504));

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: "reconciliation_required", failureStage: "file_readback", zvooveContactDbId: 9 });
    expect(events("zvoove_document_readback_unconfirmed")).toEqual([
      {
        stage: "file_readback",
        route: "AE",
        reason: "verify_unreadable",
        failure: { errorCode: "server_error", httpStatus: 504, durationMs: 31_204, timeoutMs: 60_000, traceId: "trace-504" },
        correlationId: ATTEMPT_ID,
        documentType: "identity_document",
        unit: 2,
      },
    ]);
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("upload answered but the content differs -> checksum_mismatch", async () => {
    mockGet.mockResolvedValueOnce(contacts).mockResolvedValueOnce(files(1));
    mockPostMultipart.mockResolvedValue(ok({ contactId: 7, contactDbId: 9 }) as never);
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("other") });

    await run(exportDocumentToCandidate(FILE));

    expect(events("zvoove_document_readback_unconfirmed")[0]).toMatchObject({ reason: "checksum_mismatch" });
    expect(events("zvoove_document_readback_unconfirmed")[0]).not.toHaveProperty("failure");
  });

  test.each([
    ["Kontakt lookup", "contact_lookup", () => mockGet.mockResolvedValueOnce(fail(ERR_429))],
    ["file listing", "file_listing", () => mockGet.mockResolvedValueOnce(contacts).mockResolvedValueOnce(fail(ERR_504))],
  ])("a failed %s is logged with its cause; nothing is written", async (_label, stage, setup) => {
    setup();

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: "failed", failureStage: stage });
    expect(events("zvoove_document_read_error")).toHaveLength(1);
    expect(events("zvoove_document_read_error")[0]).toMatchObject({ stage, route: "AE", correlationId: ATTEMPT_ID });
    expect(mockPostMultipart).not.toHaveBeenCalled();
    expect(mockPostJson).not.toHaveBeenCalled();
  });

  test("a Kontakt create that times out is reconciled and logged under stage contact_create", async () => {
    mockGet.mockResolvedValue(ok([])); // no Kontakt before, none after
    mockPostJson.mockResolvedValue(fail({ code: "timeout", durationMs: 10_000, timeoutMs: 10_000 }));

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: "reconciliation_required", failureStage: "contact_create" });
    expect(events("zvoove_document_write_error")[0]).toMatchObject({ stage: "candidate_contact_create", errorCode: "timeout", ambiguous: true });
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ stage: "contact_create", reason: "zero_new_after_rechecks" });
    expect(mockPostJson).toHaveBeenCalledTimes(1);
  });

  test("correlation is optional: without it correlationId is null and the outcome is the same", async () => {
    arrange({ upload: fail(ERR_504), relist: [] });

    const result = await run(exportDocumentToCandidate({ ...FILE, correlation: undefined }));

    expect(result).toMatchObject({ outcome: "reconciliation_required" });
    expect(events("zvoove_document_write_error")[0]).toMatchObject({ correlationId: null });
  });

  test("a throwing console cannot change the outcome", async () => {
    errorSpy.mockImplementation(() => {
      throw new Error("stderr closed");
    });
    arrange({ upload: fail(ERR_504), relist: [] });

    const result = await run(exportDocumentToCandidate(FILE));

    expect(result).toMatchObject({ outcome: "reconciliation_required", errorCode: "server_error" });
  });
});

describe("employee adapter — ambiguous upload diagnostics", () => {
  const EMPLOYEE = {
    employeeResourceId: "100007164",
    fileBuffer: BYTES,
    filename: FILENAME,
    mimeType: "application/pdf",
    expectedSha256: CHECKSUM,
    correlation: CORRELATION,
  };
  // One complete page of the real paged shape (zero-based PageNumber, 40 per page).
  const docs = (...ids: number[]) =>
    ok({
      metadata: { pageNumber: 0, pageSize: 40, totalPages: ids.length === 0 ? 0 : 1, totalRecords: ids.length },
      data: ids.map((id) => ({ contactId: 7, contactDbId: id })),
    });

  test("504 upload + 429 re-list: reconciliation_required, one upload, causes logged", async () => {
    mockGet.mockResolvedValueOnce(docs(1)).mockResolvedValueOnce(fail(ERR_429));
    mockPostMultipart.mockResolvedValue(fail(ERR_504));

    const result = await run(exportDocumentToEmployee(EMPLOYEE));

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 504, failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(events("zvoove_document_write_error")[0]).toMatchObject({
      stage: "employee_file_upload",
      route: "employee_file",
      httpStatus: 504,
      traceId: "trace-504",
      ambiguous: true,
      correlationId: ATTEMPT_ID,
    });
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({
      reason: "relist_failed",
      listFailure: { errorCode: "rate_limited", httpStatus: 429, retryAfterSec: 30 },
    });
    expect(events("zvoove_document_export_failure")[0]).toMatchObject({
      outcome: "reconciliation_required",
      stage: "file_upload",
      route: "employee_file",
      httpStatus: 504,
    });
    expectNothingSensitive();
  });

  test("a failed listing before the upload is logged and persisted with its code, HTTP status and list issue", async () => {
    mockGet.mockResolvedValueOnce(fail(ERR_504));

    const result = await run(exportDocumentToEmployee(EMPLOYEE));

    expect(result).toEqual({
      outcome: "failed",
      errorCode: "server_error",
      errorHttpStatus: 504,
      failureDetail: "page_failed",
      failureStage: "file_listing",
    });
    expect(events("zvoove_document_read_error")[0]).toMatchObject({ stage: "file_listing", httpStatus: 504 });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("multiple new documents -> multiple_new; unreadable read-back -> verify_unreadable", async () => {
    mockGet.mockResolvedValueOnce(docs(1)).mockResolvedValueOnce(docs(1, 2, 3));
    mockPostMultipart.mockResolvedValue(fail(ERR_504));
    await run(exportDocumentToEmployee(EMPLOYEE));
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ reason: "multiple_new" });

    errorSpy.mockClear();
    mockGet.mockReset().mockResolvedValueOnce(docs(1)).mockResolvedValueOnce(docs(1, 2));
    mockGetBinary.mockResolvedValue(fail(ERR_504));
    await run(exportDocumentToEmployee(EMPLOYEE));
    expect(events("zvoove_reconciliation_summary")[0]).toMatchObject({ reason: "verify_unreadable", verifyFailure: { httpStatus: 504 } });
  });
});

describe("presence checks keep the underlying failure category", () => {
  const input = { expectedSha256: CHECKSUM, expectedBytes: BYTES.length };

  test("listing failed because of a 429", async () => {
    const result = await verifyRemoteDocumentPresence({
      ...input,
      listFiles: async (onFailure) => {
        onFailure({ errorCode: "rate_limited", httpStatus: 429, retryAfterSec: 12 });
        return null;
      },
    });
    expect(result).toEqual({
      outcome: "unknown",
      reason: "listing_failed",
      failure: { errorCode: "rate_limited", httpStatus: 429, retryAfterSec: 12 },
    });
  });

  test("a listing that returns null without a reported cause stays exactly as before", async () => {
    const result = await verifyRemoteDocumentPresence({ ...input, listFiles: async () => null });
    expect(result).toStrictEqual({ outcome: "unknown", reason: "listing_failed" });
  });

  test("a file whose content read failed with a 504", async () => {
    mockGetBinary.mockResolvedValue(fail(ERR_504));
    const result = await verifyRemoteDocumentPresence({ ...input, listFiles: async () => [{ contactId: 7, contactDbId: 1 }] });
    expect(result).toMatchObject({
      outcome: "unknown",
      reason: "content_unreadable",
      failure: { errorCode: "server_error", httpStatus: 504, traceId: "trace-504" },
    });
  });

  test("a known file whose content read timed out", async () => {
    mockGetBinary.mockResolvedValue(fail({ code: "timeout", durationMs: 9_000, timeoutMs: 9_000 }));
    const result = await verifyRemoteDocumentPresence({ ...input, listFiles: async () => [], knownFile: { contactId: 7, contactDbId: 1 } });
    expect(result).toMatchObject({ outcome: "unknown", reason: "content_unreadable", failure: { errorCode: "timeout", timeoutMs: 9_000 } });
  });

  test("found / no_match results are untouched", async () => {
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });
    const found = await verifyRemoteDocumentPresence({ ...input, listFiles: async () => [{ contactId: 7, contactDbId: 1 }] });
    expect(found).toStrictEqual({ outcome: "found", file: { contactId: 7, contactDbId: 1 }, matchingFiles: 1 });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("other") });
    const none = await verifyRemoteDocumentPresence({ ...input, listFiles: async () => [{ contactId: 7, contactDbId: 1 }] });
    expect(none).toStrictEqual({ outcome: "no_match", filesChecked: 1 });
  });

  test("logPresenceUnknown logs only unknown results, with the cause and correlation", () => {
    logPresenceUnknown({
      purpose: "retry_guard",
      presence: { outcome: "unknown", reason: "listing_failed", failure: { errorCode: "rate_limited", httpStatus: 429 } },
      correlation: CORRELATION,
    });
    logPresenceUnknown({ purpose: "retry_guard", presence: { outcome: "no_match", filesChecked: 3 }, correlation: CORRELATION });
    expect(events("zvoove_presence_check_unknown")).toEqual([
      {
        purpose: "retry_guard",
        reason: "listing_failed",
        failure: { errorCode: "rate_limited", httpStatus: 429 },
        correlationId: ATTEMPT_ID,
        documentType: "identity_document",
        unit: 2,
      },
    ]);
  });
});
