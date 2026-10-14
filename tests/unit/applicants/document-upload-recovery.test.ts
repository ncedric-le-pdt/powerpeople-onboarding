import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  abandonPendingDocumentUpload,
  createDocumentUploadAuthorization,
} from "@/lib/applicants/document-service";

// Production bug: an upload that failed after prepare_document_upload left a
// pending_upload row that occupies the requirement's file slot. For a
// max_files = 1 requirement (Infektionsschutzbelehrung) every retry then
// failed in prepare with the generic "Verarbeitung" error. No real database
// or Storage is used.
const { chain, rpcMock, createSignedUploadUrlMock } = vi.hoisted(() => {
  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    lt: vi.fn(),
    maybeSingle: vi.fn(),
  };
  return { chain, rpcMock: vi.fn(), createSignedUploadUrlMock: vi.fn() };
});

vi.mock("server-only", () => ({}));
vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://files.example.test");
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => chain,
    rpc: rpcMock,
    storage: { from: () => ({ createSignedUploadUrl: createSignedUploadUrlMock }) },
  }),
}));

const SIGNED = {
  path: "applicants/x/y/new.pdf",
  token: "t",
  signedUrl: "http://127.0.0.1:8000/storage/v1/object/upload/sign/applicant-documents/applicants/x/y/new.pdf?token=t",
};
const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const REQUIREMENT_ID = "33333333-3333-3333-3333-333333333333";
const STALE_ID = "44444444-4444-4444-4444-444444444444";
const NEW_ID = "55555555-5555-5555-5555-555555555555";

const INPUT = {
  requirementId: REQUIREMENT_ID,
  originalFilename: "belehrung.pdf",
  mimeType: "application/pdf",
  fileSize: 2048,
};

function ownedRow(status: string, documentType = "infection_protection_instruction") {
  return {
    id: STALE_ID,
    applicant_id: APPLICANT_ID,
    requirement_id: REQUIREMENT_ID,
    document_type: documentType,
    storage_path: `applicants/${APPLICANT_ID}/${REQUIREMENT_ID}/${STALE_ID}.pdf`,
    mime_type: "application/pdf",
    file_size: 2048,
    status,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  chain.select.mockReturnThis();
  chain.eq.mockReturnThis();
  rpcMock.mockResolvedValue({ data: [], error: null });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("createDocumentUploadAuthorization — stale pending uploads", () => {
  test("an orphaned pending upload is superseded before prepare, so the retry gets the slot", async () => {
    chain.lt.mockResolvedValue({ data: [{ id: STALE_ID }], error: null });
    rpcMock.mockImplementation(async (name: string) =>
      name === "prepare_document_upload"
        ? { data: [{ document_id: NEW_ID, storage_path: "applicants/x/y/new.pdf" }], error: null }
        : { data: null, error: null },
    );
    createSignedUploadUrlMock.mockResolvedValue({ data: SIGNED, error: null });

    const result = await createDocumentUploadAuthorization(APPLICANT_ID, INPUT);

    // The browser gets a complete URL on the public origin, built at runtime
    // — never the internal gateway address, never a path it must assemble.
    expect(result).toEqual({
      success: true,
      documentId: NEW_ID,
      uploadUrl:
        "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/y/new.pdf?token=t",
    });
    const calls = rpcMock.mock.calls.map(([name]) => name);
    expect(calls).toEqual(["supersede_document", "prepare_document_upload"]);
    expect(rpcMock.mock.calls[0][1]).toEqual({ p_applicant_id: APPLICANT_ID, p_document_id: STALE_ID });
  });

  test("only pending_upload rows of this applicant and requirement older than 30 minutes are looked up", async () => {
    chain.lt.mockResolvedValue({ data: [], error: null });
    rpcMock.mockResolvedValue({ data: [{ document_id: NEW_ID, storage_path: "p" }], error: null });
    createSignedUploadUrlMock.mockResolvedValue({ data: SIGNED, error: null });
    const before = Date.now();

    await createDocumentUploadAuthorization(APPLICANT_ID, INPUT);

    expect(chain.eq).toHaveBeenCalledWith("applicant_id", APPLICANT_ID);
    expect(chain.eq).toHaveBeenCalledWith("requirement_id", REQUIREMENT_ID);
    expect(chain.eq).toHaveBeenCalledWith("status", "pending_upload");
    const [column, cutoff] = chain.lt.mock.calls[0];
    expect(column).toBe("uploaded_at");
    const ageMs = before - new Date(cutoff).getTime();
    expect(ageMs).toBeGreaterThanOrEqual(30 * 60 * 1000 - 1000);
    expect(ageMs).toBeLessThanOrEqual(30 * 60 * 1000 + 1000);
    // No confirm, no delete: nothing is ever marked uploaded here.
    expect(rpcMock.mock.calls.map(([name]) => name)).not.toContain("confirm_document_upload");
  });

  test("a failing stale lookup does not block prepare", async () => {
    chain.lt.mockResolvedValue({ data: null, error: { code: "XX000" } });
    rpcMock.mockResolvedValue({ data: [{ document_id: NEW_ID, storage_path: "p" }], error: null });
    createSignedUploadUrlMock.mockResolvedValue({ data: SIGNED, error: null });

    const result = await createDocumentUploadAuthorization(APPLICANT_ID, INPUT);

    expect(result.success).toBe(true);
    expect(rpcMock.mock.calls.map(([name]) => name)).toEqual(["prepare_document_upload"]);
  });
});

describe("abandonPendingDocumentUpload", () => {
  test("supersedes a document that is still pending_upload", async () => {
    chain.maybeSingle.mockResolvedValue({ data: ownedRow("pending_upload"), error: null });

    const result = await abandonPendingDocumentUpload(APPLICANT_ID, STALE_ID);

    expect(result).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("supersede_document", { p_applicant_id: APPLICANT_ID, p_document_id: STALE_ID });
  });

  test.each(["uploaded", "verified", "rejected", "superseded"])(
    "leaves a %s document untouched (a lost confirm response must not discard a good upload)",
    async (status) => {
      chain.maybeSingle.mockResolvedValue({ data: ownedRow(status), error: null });

      const result = await abandonPendingDocumentUpload(APPLICANT_ID, STALE_ID);

      expect(result).toEqual({ success: true });
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  test("a document of another applicant (not found) is a no-op", async () => {
    chain.maybeSingle.mockResolvedValue({ data: null, error: null });

    const result = await abandonPendingDocumentUpload(APPLICANT_ID, STALE_ID);

    expect(result).toEqual({ success: true });
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
