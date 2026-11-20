import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart } from "@/lib/zvoove/http-client";

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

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

const CANDIDATE_ID = "100007136";
const FILE_BYTES = Buffer.from("x");
const CHECKSUM = sha256Hex(FILE_BYTES);
const FILE = { candidateResourceId: CANDIDATE_ID, kontaktType: "GB" as const, fileBuffer: FILE_BYTES, filename: "belehrung.pdf", mimeType: "application/pdf", expectedSha256: CHECKSUM };

function contactsResponse(contacts: { id: number; contactTypeId: string }[]) {
  return { success: true as const, data: contacts };
}
function filesResponse(files: { contactId: number; contactDbId: number }[]) {
  return { success: true as const, data: files };
}

const OPERATOR_ENV = "ZVOOVE_CONTACT_OPERATOR_ID";
let operatorEnvSnapshot: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  // Production-like default for every test; the configuration tests
  // below override/unset it explicitly.
  operatorEnvSnapshot = process.env[OPERATOR_ENV];
  process.env[OPERATOR_ENV] = "SYS";
});

afterEach(() => {
  if (operatorEnvSnapshot === undefined) {
    delete process.env[OPERATOR_ENV];
  } else {
    process.env[OPERATOR_ENV] = operatorEnvSnapshot;
  }
});

describe("exportDocumentToCandidate — Kontakt reuse policy", () => {
  test("reuses an existing Kontakt of the target type — never creates a second one", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }])) // list contacts
      .mockResolvedValueOnce(filesResponse([])); // list files (before upload)
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 5, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 0 });
  });

  test("creates exactly one Kontakt when none of the target type exists — Ticket T11.1 v2 single-contact contract", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: true, data: 7 });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    // v2 endpoint, single object body (not array-wrapped) — the
    // deprecated v1 batch contract this replaced sent `[{...}]`.
    expect(mockPostJson).toHaveBeenCalledWith(
      expect.stringMatching(/\/v2\/candidates\/.*\/contacts$/),
      { contactTypeId: "GB", subject: "GB", completed: true, contactOperatorId: "SYS" },
    );
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 0 });
  });

  test("a Kontakt-list read failure fails the whole export cleanly (no write ever attempted)", async () => {
    mockGet.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "failed", errorCode: "server_error", errorHttpStatus: 500, failureStage: "contact_lookup" });
    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });
});

describe("exportDocumentToCandidate — checksum verification", () => {
  test("upload succeeds but downloaded content does not match checksum -> reconciliation_required, never success", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 5, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("different content") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "invalid_response", failureStage: "file_readback", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 0 });
  });

  test("a definitive upload failure (e.g. 404, the Kontakt not found) is a clean, safely-retryable failed — never reconciliation_required", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "not_found", status: 404 } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "failed", errorCode: "not_found", errorHttpStatus: 404, failureStage: "file_upload" });
  });

  test("Ticket T11 pre-commit review: a 500 during upload is NOT a clean failure — it reconciles via before/after diff like a timeout", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }]))
      .mockResolvedValueOnce(filesResponse([]))
      .mockResolvedValueOnce(filesResponse([{ contactId: 5, contactDbId: 1 }]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE.fileBuffer });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 1 });
  });

  test("an unexpected_status during upload is also treated as ambiguous, never a clean failure", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }]))
        .mockResolvedValueOnce(filesResponse([]))
        .mockResolvedValue(filesResponse([]));
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 418 } });

      const pending = exportDocumentToCandidate(FILE);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 418, failureStage: "file_upload" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("exportDocumentToCandidate — ambiguous upload write", () => {
  test("a timeout during upload reconciles via before/after diff: exactly one new file + checksum match -> success", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }]))
      .mockResolvedValueOnce(filesResponse([])) // before
      .mockResolvedValueOnce(filesResponse([{ contactId: 5, contactDbId: 1 }])); // after (reconcile re-list)
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 1 });
  });

  test("a network_error during upload with zero new files after reconciliation ends at reconciliation_required, never failed", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }]))
        .mockResolvedValueOnce(filesResponse([]))
        .mockResolvedValue(filesResponse([])); // every recheck still shows zero new files
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "network_error" } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error", failureStage: "file_upload" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an ambiguous Kontakt creation reconciles by re-listing Kontakte", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 9, contactTypeId: "GB" }])) // reconcile re-list
      .mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 9, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 0 });
  });

  test("zero new Kontakte after every bounded recheck remains reconciliation_required, never a fresh create retry, and carries the triggering error code", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([])) // before create
        .mockResolvedValue(contactsResponse([])); // every recheck still shows zero new contacts
      mockPostJson.mockResolvedValue({ success: false, error: { code: "timeout" } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(mockPostJson).toHaveBeenCalledTimes(1);
      // Ticket T11.2 — timeout is a non-HTTP failure (no response was ever
      // received), so errorHttpStatus must stay undefined/NULL, never a
      // guessed or fabricated number.
      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "timeout", errorHttpStatus: undefined, failureStage: "contact_create" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("multiple new Kontakte appearing during reconciliation is genuinely ambiguous — reconciliation_required, never a guess", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(
        contactsResponse([
          { id: 10, contactTypeId: "GB" },
          { id: 11, contactTypeId: "GB" },
        ]),
      ); // reconcile re-list: two new contacts, can't tell which (if any) is ours
    mockPostJson.mockResolvedValue({ success: false, error: { code: "network_error" } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error", failureStage: "contact_create" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("a 2xx create response whose body isn't a bare integer is treated as ambiguous, not a parse failure that guesses an id", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 12, contactTypeId: "GB" }])) // reconcile re-list
      .mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: true, data: [12] }); // legacy v1 array shape — no longer valid for v2
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 12, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 12, zvooveContactId: 12, zvooveContactDbId: 0 });
  });

  test("an unparseable 2xx create body, followed by zero new Kontakte after bounded rechecks, stays reconciliation_required with errorCode invalid_response — not the transport-error vocabulary", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([])) // before create
        .mockResolvedValue(contactsResponse([])); // every recheck still shows zero new contacts
      mockPostJson.mockResolvedValue({ success: true, data: "not-a-number" });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "invalid_response", failureStage: "contact_create" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("a reconciliation re-list failure after an ambiguous create stays reconciliation_required, carrying the original triggering error code (not the re-list's own)", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 503 } }); // reconcile re-list itself fails
    mockPostJson.mockResolvedValue({ success: false, error: { code: "timeout" } });

    const result = await exportDocumentToCandidate(FILE);

    // The original create-attempt's own triggering code/status (timeout,
    // no status) is preserved — the re-list's own 503 never leaks in.
    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "timeout", errorHttpStatus: undefined, failureStage: "contact_create" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("a create rejected with HTTP 400 is a definitive rejection: failed / unexpected_status / 400 at stage contact_create, no reconciliation, no upload", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([])); // before create
    mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400 } });

    const result = await exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });

    expect(result).toEqual({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 400, failureStage: "contact_create" });
    expect(mockGet).toHaveBeenCalledTimes(1); // no reconciliation re-list
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("a create rejected with HTTP 422 is likewise a definitive rejection (failed, status preserved)", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 422 } });

    const result = await exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });

    expect(result).toEqual({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 422, failureStage: "contact_create" });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("a create answered with an unmapped, undocumented status (409) stays ambiguous — reconciled, then reconciliation_required", async () => {
    vi.useFakeTimers();
    try {
      mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValue(contactsResponse([]));
      mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 409 } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 409, failureStage: "contact_create" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("Ticket T11.2 — a 500 create that reconciliation proves actually succeeded persists as a clean success, carrying no error diagnostic fields", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 20, contactTypeId: "GB" }])) // reconcile re-list finds exactly one new match
      .mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 20, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 20, zvooveContactId: 20, zvooveContactDbId: 0 });
    expect(result).not.toHaveProperty("errorCode");
    expect(result).not.toHaveProperty("errorHttpStatus");
  });
});

describe("exportDocumentToCandidate — shared-AE orchestration (two residence_permit files + work_permit, real adapter calls in sequence, only the HTTP layer mocked)", () => {
  test("no existing AE Kontakt: the first of three AE-routed documents creates it, the second and third observe and reuse it — exactly one Kontakt-create POST, three uploads", async () => {
    const docA = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("residence-front-bytes"), expectedSha256: sha256Hex(Buffer.from("residence-front-bytes")), filename: "residence-front.pdf" };
    const docB = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("residence-back-bytes"), expectedSha256: sha256Hex(Buffer.from("residence-back-bytes")), filename: "residence-back.pdf" };
    const docC = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("work-permit-bytes"), expectedSha256: sha256Hex(Buffer.from("work-permit-bytes")), filename: "work-permit.pdf" };

    // Call 1 (residence_permit, first file): no AE Kontakt exists yet.
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // listContacts (before create)
      .mockResolvedValueOnce(filesResponse([])); // listContactFiles (beforeFiles)
    mockPostJson.mockResolvedValueOnce({ success: true, data: 50 }); // creates Kontakt 50
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 501, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docA.fileBuffer });

    const resultA = await exportDocumentToCandidate(docA);
    expect(resultA).toEqual({ outcome: "success", zvooveKontaktId: 50, zvooveContactId: 501, zvooveContactDbId: 9000 });

    // Call 2 (residence_permit, second file): Kontakt 50 now exists remotely (simulating
    // real post-create state) — must be reused, not re-created.
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 50, contactTypeId: "AE" }])) // listContacts finds it
      .mockResolvedValueOnce(filesResponse([{ contactId: 501, contactDbId: 9000 }])); // beforeFiles includes doc A's file
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 502, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docB.fileBuffer });

    const resultB = await exportDocumentToCandidate(docB);
    expect(resultB).toEqual({ outcome: "success", zvooveKontaktId: 50, zvooveContactId: 502, zvooveContactDbId: 9000 });

    // Call 3 (work_permit): same Kontakt, now with two prior files.
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 50, contactTypeId: "AE" }]))
      .mockResolvedValueOnce(
        filesResponse([
          { contactId: 501, contactDbId: 9000 },
          { contactId: 502, contactDbId: 9000 },
        ]),
      );
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 503, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docC.fileBuffer });

    const resultC = await exportDocumentToCandidate(docC);
    expect(resultC).toEqual({ outcome: "success", zvooveKontaktId: 50, zvooveContactId: 503, zvooveContactDbId: 9000 });

    // The whole point of the scenario: exactly one Kontakt-create POST
    // across all three documents, and exactly three file uploads.
    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(mockPostMultipart).toHaveBeenCalledTimes(3);
    expect([resultA, resultB, resultC].map((r) => (r as { zvooveKontaktId: number }).zvooveKontaktId)).toEqual([50, 50, 50]);
    expect([resultA, resultB, resultC].map((r) => (r as { zvooveContactId: number }).zvooveContactId)).toEqual([501, 502, 503]);
  });

  test("a pre-existing AE Kontakt is reused by all three documents — zero Kontakt-create POSTs", async () => {
    const docA = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("work-permit-bytes-2"), expectedSha256: sha256Hex(Buffer.from("work-permit-bytes-2")), filename: "work-permit.pdf" };
    const docB = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("residence-bytes-2"), expectedSha256: sha256Hex(Buffer.from("residence-bytes-2")), filename: "residence.pdf" };

    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 3, contactTypeId: "AE" }])) // already exists, e.g. Jasin's real AE Kontakt
      .mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 601, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docA.fileBuffer });
    const resultA = await exportDocumentToCandidate(docA);

    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 3, contactTypeId: "AE" }]))
      .mockResolvedValueOnce(filesResponse([{ contactId: 601, contactDbId: 9000 }]));
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 602, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docB.fileBuffer });
    const resultB = await exportDocumentToCandidate(docB);

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(resultA).toEqual({ outcome: "success", zvooveKontaktId: 3, zvooveContactId: 601, zvooveContactDbId: 9000 });
    expect(resultB).toEqual({ outcome: "success", zvooveKontaktId: 3, zvooveContactId: 602, zvooveContactDbId: 9000 });
  });
});

describe("exportDocumentToCandidate — zvoove_document_write_rejected diagnostic log (CREATE vs FILE UPLOAD 400 investigation)", () => {
  const ALLOWED_LOG_KEYS = ["stage", "route", "httpStatus", "errorCode", "problem", "ambiguous", "correlationId", "fileSizeBytes"];
  const PROBLEM = {
    status: 400,
    title: "One or more validation errors occurred.",
    validationFields: ["ContactTypeId"],
    traceId: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    detailPresent: true,
    detailLength: 42,
  };
  const AE_FILE = { ...FILE, kontaktType: "AE" as const, filename: "Personalausweis-Max-Mustermann.pdf" };

  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    vi.useRealTimers();
  });

  function rejectionLogs(): unknown[][] {
    return (consoleErrorSpy.mock.calls as unknown[][]).filter((call) => call[0] === "zvoove_document_write_rejected");
  }

  function expectOnlyWhitelistedContent(payload: Record<string, unknown>) {
    for (const key of Object.keys(payload)) {
      expect(ALLOWED_LOG_KEYS).toContain(key);
    }
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(CANDIDATE_ID);
    expect(serialized).not.toContain(AE_FILE.filename);
    expect(serialized).not.toContain(AE_FILE.mimeType);
    expect(serialized).not.toContain(CHECKSUM);
  }

  test("CREATE 400 emits exactly one log with stage candidate_contact_create, and the outcome is a definitive failed / unexpected_status / 400", async () => {
    vi.useFakeTimers();
    mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValue(contactsResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400, problem: PROBLEM } });

    const pending = exportDocumentToCandidate(AE_FILE);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toEqual({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 400, failureStage: "contact_create" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
    const logs = rejectionLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toEqual({ stage: "candidate_contact_create", route: "AE", httpStatus: 400, errorCode: "unexpected_status", problem: PROBLEM, ambiguous: false, correlationId: null });
    expectOnlyWhitelistedContent(logs[0][1] as Record<string, unknown>);
  });

  test("FILE UPLOAD 400 (existing Kontakt reused) emits exactly one log with stage candidate_contact_file_upload, outcome is a definitive failed", async () => {
    vi.useFakeTimers();
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 3, contactTypeId: "AE" }]))
      .mockResolvedValueOnce(filesResponse([]))
      .mockResolvedValue(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400, problem: PROBLEM } });

    const pending = exportDocumentToCandidate(AE_FILE);
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toEqual({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 400, failureStage: "file_upload" });
    expect(mockPostJson).not.toHaveBeenCalled();
    const logs = rejectionLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toEqual({ stage: "candidate_contact_file_upload", route: "AE", httpStatus: 400, errorCode: "unexpected_status", problem: PROBLEM, ambiguous: false, fileSizeBytes: AE_FILE.fileBuffer.length, correlationId: null });
    expectOnlyWhitelistedContent(logs[0][1] as Record<string, unknown>);
  });

  test("a 400 without a problem summary still logs, simply without a problem key", async () => {
    vi.useFakeTimers();
    mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValue(contactsResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400 } });

    const pending = exportDocumentToCandidate(AE_FILE);
    await vi.runAllTimersAsync();
    await pending;

    const logs = rejectionLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toStrictEqual({ stage: "candidate_contact_create", route: "AE", httpStatus: 400, errorCode: "unexpected_status", ambiguous: false, correlationId: null });
  });

  test("reusing an existing Kontakt with a successful upload emits no rejection log (and no CREATE)", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 3, contactTypeId: "AE" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 3, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToCandidate(AE_FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 3, zvooveContactId: 3, zvooveContactDbId: 0 });
    expect(mockPostJson).not.toHaveBeenCalled();
    expect(rejectionLogs()).toHaveLength(0);
  });

  // 400 only: every other HTTP status and every transport failure must stay
  // exactly as silent as before this diagnostic patch.
  const NON_400_ERRORS = [
    ["404", { code: "not_found" as const, status: 404 }],
    ["422", { code: "unexpected_status" as const, status: 422 }],
    ["429", { code: "rate_limited" as const, status: 429 }],
    ["500", { code: "server_error" as const, status: 500 }],
    ["network_error", { code: "network_error" as const }],
    ["timeout", { code: "timeout" as const }],
  ] as const;

  test.each(NON_400_ERRORS)("CREATE %s does NOT emit the diagnostic log", async (_label, error) => {
    vi.useFakeTimers();
    mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValue(contactsResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error });

    const pending = exportDocumentToCandidate(AE_FILE);
    await vi.runAllTimersAsync();
    await pending;

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(rejectionLogs()).toHaveLength(0);
  });

  test.each(NON_400_ERRORS)("FILE UPLOAD %s does NOT emit the diagnostic log", async (_label, error) => {
    vi.useFakeTimers();
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 3, contactTypeId: "AE" }]))
      .mockResolvedValueOnce(filesResponse([]))
      .mockResolvedValue(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: false, error });

    const pending = exportDocumentToCandidate(AE_FILE);
    await vi.runAllTimersAsync();
    await pending;

    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(rejectionLogs()).toHaveLength(0);
  });
});

describe("exportDocumentToCandidate — ContactOperatorId on Kontakt CREATE (ZVOOVE_CONTACT_OPERATOR_ID)", () => {
  const CREATE_PATH = /\/temp-staffing-de\/v2\/candidates\/100007136\/contacts$/;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  function mockSuccessfulCreateAndUpload(newKontaktId: number) {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // list Kontakte: none of the target type
      .mockResolvedValueOnce(filesResponse([])); // list files before upload
    mockPostJson.mockResolvedValue({ success: true, data: newKontaktId });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 900, contactDbId: 1 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });
  }

  // A — the create body carries the configured operator, for every route.
  test.each([["GB" as const], ["AE" as const], ["IS" as const]])(
    "a new %s Kontakt is created with { contactTypeId, subject: contactTypeId, completed: true, contactOperatorId }",
    async (route) => {
      mockSuccessfulCreateAndUpload(41);

      await exportDocumentToCandidate({ ...FILE, kontaktType: route });

      expect(mockPostJson).toHaveBeenCalledTimes(1);
      expect(mockPostJson).toHaveBeenCalledWith(expect.stringMatching(CREATE_PATH), {
        contactTypeId: route,
        subject: route,
        completed: true,
        contactOperatorId: "SYS",
      });
    },
  );

  test("the operator comes from configuration, not a hard-coded value", async () => {
    process.env.ZVOOVE_CONTACT_OPERATOR_ID = "OPX-1";
    mockSuccessfulCreateAndUpload(41);

    await exportDocumentToCandidate({ ...FILE, kontaktType: "GB" });

    expect(mockPostJson).toHaveBeenCalledWith(expect.stringMatching(CREATE_PATH), {
      contactTypeId: "GB",
      subject: "GB",
      completed: true,
      contactOperatorId: "OPX-1",
    });
  });

  // E — the upload after a successful create is unchanged and targets the new Kontakt.
  test("after a successful create, the file is uploaded to the new Kontakt and the export succeeds", async () => {
    mockSuccessfulCreateAndUpload(41);

    const result = await exportDocumentToCandidate({ ...FILE, kontaktType: "GB" });

    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(mockPostMultipart).toHaveBeenCalledWith(
      "/temp-staffing-de/v2/candidates/100007136/contacts/files",
      { ContactId: "41", FileType: "File" },
      { buffer: FILE_BYTES, filename: FILE.filename, mimeType: FILE.mimeType },
      "File",
    );
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 41, zvooveContactId: 900, zvooveContactDbId: 1 });
  });

  // B — reuse is unchanged and never needs the operator configuration.
  test.each([["SYS"], [undefined]])(
    "an existing Kontakt of the target type is reused without any CREATE (operator config: %s)",
    async (operator) => {
      if (operator === undefined) delete process.env.ZVOOVE_CONTACT_OPERATOR_ID;
      mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "GB" }])).mockResolvedValueOnce(filesResponse([]));
      mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 900, contactDbId: 1 } });
      mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

      const result = await exportDocumentToCandidate({ ...FILE, kontaktType: "GB" });

      expect(mockPostJson).not.toHaveBeenCalled();
      expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 900, zvooveContactDbId: 1 });
    },
  );

  // C — missing/invalid configuration: no POST at all, clean configuration failure.
  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace only", "   "],
    ["contains a space", "S YS"],
    ["contains punctuation", "SYS;DROP"],
    ["longer than 32 characters", "A".repeat(33)],
  ])("operator config %s → no CREATE is sent, result is failed / configuration_error", async (_label, value) => {
    if (value === undefined) delete process.env.ZVOOVE_CONTACT_OPERATOR_ID;
    else process.env.ZVOOVE_CONTACT_OPERATOR_ID = value;
    mockGet.mockResolvedValueOnce(contactsResponse([]));

    const result = await exportDocumentToCandidate({ ...FILE, kontaktType: "GB" });

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "failed", errorCode: "configuration_error", failureStage: "contact_create" });
    const configLogs = (consoleErrorSpy.mock.calls as unknown[][]).filter((c) => c[0] === "zvoove_contact_operator_id_not_configured");
    expect(configLogs).toEqual([["zvoove_contact_operator_id_not_configured", { route: "GB" }]]);
  });

  // HTTP 400 on CREATE (still ambiguous → reconciliation_required) is covered
  // unchanged by the existing "Ticket T11.2 … unexpected_status 400" tests
  // above, which now run with the operator configured.
});

describe("exportDocumentToCandidate — Belehrungsnachweis next to the Einreichungsnachweis (PE Kontakt)", () => {
  const PE_FILE = { ...FILE, kontaktType: "PE" as const, filename: "Belehrungsnachweis_2026-11-20_abcdef12.pdf" };

  test("an existing PE Kontakt that already holds the Einreichungsnachweis receives the second PDF: one upload to that Kontakt, no Kontakt created, nothing else written", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 9, contactTypeId: "AE" }, { id: 5, contactTypeId: "PE" }]))
      .mockResolvedValueOnce(filesResponse([{ contactId: 100, contactDbId: 1 }])); // the Einreichungsnachweis is already there
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 101, contactDbId: 1 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(PE_FILE);

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    const [path, fields, file, fileField] = mockPostMultipart.mock.calls[0];
    expect(path).toMatch(/\/v2\/candidates\/100007136\/contacts\/files$/);
    expect(fields).toEqual({ ContactId: "5", FileType: "File" });
    expect(file).toMatchObject({ filename: "Belehrungsnachweis_2026-11-20_abcdef12.pdf", mimeType: "application/pdf" });
    expect(fileField).toBe("File");
    expect(result.outcome).toBe("success");
  });

  test("several PE Kontakte: the one PowerPeople created itself (Thema PE) comes first, otherwise the oldest — deterministic, never list order", async () => {
    mockGet
      .mockResolvedValueOnce({
        success: true as const,
        data: [
          { id: 30, contactTypeId: "PE", subject: "Unterlagen manuell" },
          { id: 12, contactTypeId: "PE", subject: "PE" },
          { id: 8, contactTypeId: "PE", subject: "Anderes" },
        ],
      })
      .mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 12, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    await exportDocumentToCandidate(PE_FILE);
    expect(mockPostMultipart.mock.calls[0][1]).toMatchObject({ ContactId: "12" });
  });

  test("no PE Kontakt yet: exactly one is created through the verified candidate contact mechanism, then the PDF is attached to it", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 9, contactTypeId: "AE" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: true, data: 21 });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 21, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(PE_FILE);

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(mockPostJson).toHaveBeenCalledWith(
      expect.stringMatching(/\/v2\/candidates\/.*\/contacts$/),
      { contactTypeId: "PE", subject: "PE", completed: true, contactOperatorId: "SYS" },
    );
    expect(mockPostMultipart.mock.calls[0][1]).toMatchObject({ ContactId: "21" });
    expect(result.outcome).toBe("success");
  });
});
