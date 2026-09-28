import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDocumentDownloadUrl } from "@/lib/applicants/document-service";

// Pure unit test — no real network/database. Same mocking convention as
// tests/unit/office/document-review-service.test.ts: "server-only" is
// neutralized only because the real package throws unconditionally on
// import outside a Next.js server-bundle context; "@/lib/supabase/admin"
// is mocked so createAdminClient() never reads real credentials or opens
// any real network/Storage connection.
const { tableSelectChain, storageFromMock, createSignedUrlMock } = vi.hoisted(() => {
  const createSignedUrlMock = vi.fn();
  const storageFromMock = vi.fn(() => ({ createSignedUrl: createSignedUrlMock }));
  const tableSelectChain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(),
  };
  return { tableSelectChain, storageFromMock, createSignedUrlMock };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => tableSelectChain,
    storage: { from: storageFromMock },
  }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const DOCUMENT_ID = "22222222-2222-2222-2222-222222222222";

const OWNED_ROW = {
  id: DOCUMENT_ID,
  applicant_id: APPLICANT_ID,
  requirement_id: "33333333-3333-3333-3333-333333333333",
  storage_path: `${APPLICANT_ID}/some-document.pdf`,
  mime_type: "application/pdf",
  file_size: 1024,
  status: "uploaded",
};

// The exact shape the Supabase SDK builds a signed URL in: the admin
// client's own internal base origin (SUPABASE_INTERNAL_URL, or its
// NEXT_PUBLIC_SUPABASE_URL fallback) + /storage/v1/object/sign/... — see
// lib/supabase/urls.ts's toPublicStorageUrl doc comment.
const INTERNAL_SIGNED_URL =
  "http://127.0.0.1:8000/storage/v1/object/sign/applicant-documents/some-document.pdf?token=abc123&download=";

describe("createDocumentDownloadUrl", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    tableSelectChain.maybeSingle.mockReset();
    createSignedUrlMock.mockReset();
  });

  afterEach(() => {
    process.env = envSnapshot;
  });

  test("rewrites the SDK's internal-origin signed URL onto the public origin, keeping path and query", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bewerberbogen.power-people.eu";
    tableSelectChain.maybeSingle.mockResolvedValue({ data: OWNED_ROW, error: null });
    createSignedUrlMock.mockResolvedValue({ data: { signedUrl: INTERNAL_SIGNED_URL }, error: null });

    const result = await createDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID);

    expect(result).toEqual({
      success: true,
      signedUrl:
        "https://bewerberbogen.power-people.eu/storage/v1/object/sign/applicant-documents/some-document.pdf?token=abc123&download=",
    });
  });

  test("Ticket P1: a retired identity_document is treated as nonexistent — never reaches Storage", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bewerberbogen.power-people.eu";
    tableSelectChain.maybeSingle.mockResolvedValue({
      data: { ...OWNED_ROW, document_type: "identity_document", status: "verified" },
      error: null,
    });

    const result = await createDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID);

    expect(result.success).toBe(false);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });

  test("a non-downloadable status (pending_upload) never reaches Storage", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://bewerberbogen.power-people.eu";
    tableSelectChain.maybeSingle.mockResolvedValue({
      data: { ...OWNED_ROW, status: "pending_upload" },
      error: null,
    });

    const result = await createDocumentDownloadUrl(APPLICANT_ID, DOCUMENT_ID);

    expect(result.success).toBe(false);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });
});
