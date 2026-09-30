import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeApplicantDocumentHistory,
  getOfficeDocumentDownloadUrl,
  rejectOfficeDocument,
  verifyOfficeDocument,
} from "@/lib/office/document-review-service";

// Pure unit tests — no real network/database. Same mocking convention
// as tests/unit/office/applicants-list-service.test.ts and
// applicant-detail-service.test.ts: "server-only" is neutralized only
// because the real package throws unconditionally on import outside a
// Next.js server-bundle context; "@/lib/supabase/admin" is mocked so
// createAdminClient() never reads real credentials or opens any real
// network/Storage connection.
const { rpcMock, storageFromMock, createSignedUrlMock, tableSelectChain } = vi.hoisted(() => {
  const createSignedUrlMock = vi.fn();
  const storageFromMock = vi.fn(() => ({ createSignedUrl: createSignedUrlMock }));
  const tableSelectChain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(),
  };
  return { rpcMock: vi.fn(), storageFromMock, createSignedUrlMock, tableSelectChain };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => tableSelectChain,
    storage: { from: storageFromMock },
  }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const DOCUMENT_ID = "22222222-2222-2222-2222-222222222222";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const INVALID_ID = "not-a-uuid";

describe("verifyOfficeDocument", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a successful RPC call returns success", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await verifyOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "Mannheim");

    // The committed state is returned so the Office row can show it immediately.
    expect(result).toEqual({ success: true, document: { status: "verified", rejectionReason: null } });
    expect(rpcMock).toHaveBeenCalledWith("office_verify_applicant_document", {
      p_applicant_id: APPLICANT_ID,
      p_document_id: DOCUMENT_ID,
      p_office_user_id: OFFICE_USER_ID,
      p_office_branch: "Mannheim",
    });
  });

  test("a P0003 (state conflict) error maps to the stale-state message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", message: "document is not in a reviewable state" } });

    const result = await verifyOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("nicht mehr in einem prüfbaren Zustand");
    }
  });

  test("a P0002 (not found) error maps to the generic message, not the raw detail", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002", message: "document not found for internal-id-123" } });

    const result = await verifyOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).not.toContain("internal-id-123");
    }
  });

  test("an invalid applicantId/documentId never reaches the RPC", async () => {
    const result = await verifyOfficeDocument(INVALID_ID, DOCUMENT_ID, OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe("rejectOfficeDocument", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a successful call trims the reason before sending it", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await rejectOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "  Bild ist unscharf  ", "Mannheim");

    // Returns exactly the stored (trimmed) reason with the committed status.
    expect(result).toEqual({ success: true, document: { status: "rejected", rejectionReason: "Bild ist unscharf" } });
    expect(rpcMock).toHaveBeenCalledWith("office_reject_applicant_document", {
      p_applicant_id: APPLICANT_ID,
      p_document_id: DOCUMENT_ID,
      p_office_user_id: OFFICE_USER_ID,
      p_rejection_reason: "Bild ist unscharf",
      p_office_branch: "Mannheim",
    });
  });

  test("an empty (or whitespace-only) reason is rejected before the RPC is ever called", async () => {
    const result = await rejectOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "   ", "Mannheim");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a reason over 1000 characters is rejected before the RPC is ever called", async () => {
    const result = await rejectOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "x".repeat(1001), "Mannheim");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a reason at exactly 1000 characters is accepted", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await rejectOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "x".repeat(1000), "Mannheim");

    expect(result.success).toBe(true);
  });

  test("a P0004 (validation) error from the RPC maps to the invalid-reason message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0004", message: "rejection reason is required" } });

    const result = await rejectOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "valid reason", "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).not.toContain("rejection reason is required");
    }
  });

  test("a P0003 (state conflict) error maps to the stale-state message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", message: "document is not in a reviewable state" } });

    const result = await rejectOfficeDocument(APPLICANT_ID, DOCUMENT_ID, OFFICE_USER_ID, "valid reason", "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("nicht mehr in einem prüfbaren Zustand");
    }
  });
});

describe("getOfficeApplicantDocumentHistory", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps snake_case rows to the camelCase DTO", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          document_id: DOCUMENT_ID,
          requirement_id: "44444444-4444-4444-4444-444444444444",
          document_type: "infection_protection_instruction",
          status: "superseded",
          original_filename: "old.png",
          uploaded_at: "2026-07-01T00:00:00Z",
          verified_at: null,
          rejected_at: "2026-07-02T00:00:00Z",
          rejection_reason: "Falsches Dokument",
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantDocumentHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([
      {
        documentId: DOCUMENT_ID,
        requirementId: "44444444-4444-4444-4444-444444444444",
        documentType: "infection_protection_instruction",
        status: "superseded",
        originalFilename: "old.png",
        uploadedAt: "2026-07-01T00:00:00Z",
        verifiedAt: null,
        rejectedAt: "2026-07-02T00:00:00Z",
        rejectionReason: "Falsches Dokument",
      },
    ]);
  });

  test("Ticket P1: a historical identity_document version is never returned to Office", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          document_id: DOCUMENT_ID,
          requirement_id: "55555555-5555-5555-5555-555555555555",
          document_type: "identity_document",
          status: "superseded",
          original_filename: "ausweis-alt.png",
          uploaded_at: "2026-07-01T00:00:00Z",
          verified_at: null,
          rejected_at: null,
          rejection_reason: null,
        },
      ],
      error: null,
    });

    expect(await getOfficeApplicantDocumentHistory(APPLICANT_ID, "Mannheim")).toEqual([]);
  });

  test("an empty result maps to an empty array", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantDocumentHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([]);
  });

  test("a null data response maps to an empty array", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await getOfficeApplicantDocumentHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([]);
  });

  test("an RPC error throws rather than returning an empty history silently", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XXYYY", message: "boom" } });

    await expect(getOfficeApplicantDocumentHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow();
  });
});

// The exact shape the Supabase SDK builds a signed URL in: the admin
// client's own internal base origin (SUPABASE_INTERNAL_URL, or its
// NEXT_PUBLIC_SUPABASE_URL fallback) + /storage/v1/object/sign/... — see
// lib/supabase/urls.ts's toPublicStorageUrl doc comment. Every downloadable
// test below uses this instead of an arbitrary origin so the public-URL
// rewrite these tests exercise reflects a real Storage response.
const INTERNAL_SIGNED_URL =
  "http://127.0.0.1:8000/storage/v1/object/sign/applicant-documents/some/path.png?token=abc123";
const PUBLIC_SIGNED_URL =
  "https://bewerberbogen.power-people.eu/storage/v1/object/sign/applicant-documents/some/path.png?token=abc123";

describe("getOfficeDocumentDownloadUrl", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bewerberbogen.power-people.eu";
    tableSelectChain.maybeSingle.mockReset();
    createSignedUrlMock.mockReset();
    storageFromMock.mockClear();
  });

  afterEach(() => {
    process.env = envSnapshot;
  });

  // getOfficeDocumentDownloadUrl now checks the applicant's branch
  // (a query against applicant_profiles) before it ever queries
  // applicant_documents — both queries go through the same shared
  // tableSelectChain.maybeSingle mock (the "@/lib/supabase/admin" mock's
  // from() ignores the table name), so every test below queues the
  // branch-check response first via mockResolvedValueOnce, then the
  // applicant_documents row as the second queued response.

  test("a downloadable document returns a signed URL rewritten onto the public origin", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({
      data: { storage_path: "applicant-documents/some/path.png", status: "uploaded" },
      error: null,
    });
    createSignedUrlMock.mockResolvedValue({ data: { signedUrl: INTERNAL_SIGNED_URL }, error: null });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(result).toEqual({ success: true, signedUrl: PUBLIC_SIGNED_URL });
  });

  test("never includes the storage path in the returned client-facing shape", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({
      data: { storage_path: "applicant-documents/some/path.png", status: "uploaded" },
      error: null,
    });
    createSignedUrlMock.mockResolvedValue({ data: { signedUrl: INTERNAL_SIGNED_URL }, error: null });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(JSON.stringify(result)).not.toContain("storage_path");
  });

  test("a missing document (wrong applicant or unknown id) returns a generic failure", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: null, error: null });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });

  test("Ticket P1: a retired identity_document can never be opened — generic failure, no signed URL", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({
      data: { storage_path: "applicant-documents/some/ausweis.png", status: "verified", document_type: "identity_document" },
      error: null,
    });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });

  test("a pending_upload document is not downloadable", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({
      data: { storage_path: "applicant-documents/some/path.png", status: "pending_upload" },
      error: null,
    });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });

  test("a superseded (historical) document is still downloadable", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({
      data: { storage_path: "applicant-documents/some/path.png", status: "superseded" },
      error: null,
    });
    createSignedUrlMock.mockResolvedValue({ data: { signedUrl: INTERNAL_SIGNED_URL }, error: null });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(result.success).toBe(true);
  });

  test("a Storage signing failure returns a generic error", async () => {
    tableSelectChain.maybeSingle.mockResolvedValueOnce({ data: { branch: "Mannheim" }, error: null });
    tableSelectChain.maybeSingle.mockResolvedValueOnce({
      data: { storage_path: "applicant-documents/some/path.png", status: "uploaded" },
      error: null,
    });
    createSignedUrlMock.mockResolvedValue({ data: null, error: { name: "StorageError" } });

    const result = await getOfficeDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID, "Mannheim");

    expect(result.success).toBe(false);
  });

  test("an invalid applicantId/documentId never reaches the database", async () => {
    const result = await getOfficeDocumentDownloadUrl(INVALID_ID, DOCUMENT_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(tableSelectChain.maybeSingle).not.toHaveBeenCalled();
  });
});
