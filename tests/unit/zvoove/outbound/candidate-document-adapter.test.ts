import { describe, test, expect, vi, beforeEach } from "vitest";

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
const FILE = { candidateResourceId: CANDIDATE_ID, kontaktType: "PA" as const, fileBuffer: FILE_BYTES, filename: "id.pdf", mimeType: "application/pdf", expectedSha256: CHECKSUM };

function contactsResponse(contacts: { id: number; contactTypeId: string }[]) {
  return { success: true as const, data: contacts };
}
function filesResponse(files: { contactId: number; contactDbId: number }[]) {
  return { success: true as const, data: files };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("exportDocumentToCandidate — Kontakt reuse policy", () => {
  test("reuses an existing Kontakt of the target type — never creates a second one", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }])) // list contacts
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
      { contactTypeId: "PA", completed: true },
    );
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 0 });
  });

  test("a Kontakt-list read failure fails the whole export cleanly (no write ever attempted)", async () => {
    mockGet.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "failed" });
    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });
});

describe("exportDocumentToCandidate — checksum verification", () => {
  test("upload succeeds but downloaded content does not match checksum -> reconciliation_required, never success", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 5, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("different content") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "invalid_response" });
  });

  test("a definitive upload failure (e.g. 404, the Kontakt not found) is a clean, safely-retryable failed — never reconciliation_required", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "not_found", status: 404 } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "failed", errorCode: "not_found", errorHttpStatus: 404 });
  });

  test("Ticket T11 pre-commit review: a 500 during upload is NOT a clean failure — it reconciles via before/after diff like a timeout", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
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
        .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
        .mockResolvedValueOnce(filesResponse([]))
        .mockResolvedValue(filesResponse([]));
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 418 } });

      const pending = exportDocumentToCandidate(FILE);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 418 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("exportDocumentToCandidate — ambiguous upload write", () => {
  test("a timeout during upload reconciles via before/after diff: exactly one new file + checksum match -> success", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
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
        .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
        .mockResolvedValueOnce(filesResponse([]))
        .mockResolvedValue(filesResponse([])); // every recheck still shows zero new files
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "network_error" } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an ambiguous Kontakt creation reconciles by re-listing Kontakte", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 9, contactTypeId: "PA" }])) // reconcile re-list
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
      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "timeout", errorHttpStatus: undefined });
    } finally {
      vi.useRealTimers();
    }
  });

  test("multiple new Kontakte appearing during reconciliation is genuinely ambiguous — reconciliation_required, never a guess", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(
        contactsResponse([
          { id: 10, contactTypeId: "PA" },
          { id: 11, contactTypeId: "PA" },
        ]),
      ); // reconcile re-list: two new contacts, can't tell which (if any) is ours
    mockPostJson.mockResolvedValue({ success: false, error: { code: "network_error" } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("a 2xx create response whose body isn't a bare integer is treated as ambiguous, not a parse failure that guesses an id", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 12, contactTypeId: "PA" }])) // reconcile re-list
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

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "invalid_response" });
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
    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "timeout", errorHttpStatus: undefined });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("Ticket T11.2 — a create attempt returning unexpected_status 400, unresolved by reconciliation, persists reconciliation_required / unexpected_status / 400", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([])) // before create
        .mockResolvedValue(contactsResponse([])); // every recheck still shows zero new contacts
      mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400 } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 400 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("Ticket T11.2 — a create attempt returning unexpected_status 422, unresolved by reconciliation, persists reconciliation_required / unexpected_status / 422", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([])) // before create
        .mockResolvedValue(contactsResponse([])); // every recheck still shows zero new contacts
      mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 422 } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("Ticket T11.2 — an unexpected_status 400 create that reconciliation proves actually succeeded persists as a clean success, carrying no error diagnostic fields", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 20, contactTypeId: "PA" }])) // reconcile re-list finds exactly one new match
      .mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400 } });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 20, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 20, zvooveContactId: 20, zvooveContactDbId: 0 });
    expect(result).not.toHaveProperty("errorCode");
    expect(result).not.toHaveProperty("errorHttpStatus");
  });
});

describe("exportDocumentToCandidate — Ticket T11.4 shared-AE orchestration (identity_document + residence_permit + work_permit, real adapter calls in sequence, only the HTTP layer mocked)", () => {
  test("no existing AE Kontakt: the first of three AE-routed documents creates it, the second and third observe and reuse it — exactly one Kontakt-create POST, three uploads", async () => {
    const docA = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("identity-bytes"), expectedSha256: sha256Hex(Buffer.from("identity-bytes")), filename: "identity.pdf" };
    const docB = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("residence-bytes"), expectedSha256: sha256Hex(Buffer.from("residence-bytes")), filename: "residence.pdf" };
    const docC = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("work-permit-bytes"), expectedSha256: sha256Hex(Buffer.from("work-permit-bytes")), filename: "work-permit.pdf" };

    // Call 1 (identity_document): no AE Kontakt exists yet.
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // listContacts (before create)
      .mockResolvedValueOnce(filesResponse([])); // listContactFiles (beforeFiles)
    mockPostJson.mockResolvedValueOnce({ success: true, data: 50 }); // creates Kontakt 50
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 501, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docA.fileBuffer });

    const resultA = await exportDocumentToCandidate(docA);
    expect(resultA).toEqual({ outcome: "success", zvooveKontaktId: 50, zvooveContactId: 501, zvooveContactDbId: 9000 });

    // Call 2 (residence_permit): Kontakt 50 now exists remotely (simulating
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
    const docA = { ...FILE, kontaktType: "AE" as const, fileBuffer: Buffer.from("identity-bytes-2"), expectedSha256: sha256Hex(Buffer.from("identity-bytes-2")), filename: "identity.pdf" };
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

  test("no request with contactTypeId 'PA' is ever sent while identity_document routes to AE", async () => {
    const docA = { ...FILE, kontaktType: "AE" as const };
    mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValueOnce({ success: true, data: 60 });
    mockPostMultipart.mockResolvedValueOnce({ success: true, data: { contactId: 701, contactDbId: 9000 } });
    mockGetBinary.mockResolvedValueOnce({ success: true, data: docA.fileBuffer });

    await exportDocumentToCandidate(docA);

    expect(mockPostJson).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ contactTypeId: "AE" }));
    expect(mockPostJson).not.toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ contactTypeId: "PA" }));
  });
});
