import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock, from: vi.fn() }) }));

import { getApplicantDocumentsForExport, recordDocumentExportResult } from "@/lib/zvoove/outbound/document-export-rpc";

const BASE = {
  claimToken: "claim",
  applicantId: "app",
  applicantDocumentId: "doc-front",
  sha256Checksum: "a".repeat(64),
  resolvedResourceType: "candidate" as const,
  resolvedResourceId: "100007136",
  documentRoute: "AE",
  status: "success" as const,
};

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: [{ id: "e1" }], error: null });
});

describe("recordDocumentExportResult — source documents of a combined PDF", () => {
  test("a single document sends no source list: recorded exactly as before", async () => {
    await recordDocumentExportResult(BASE);

    expect(rpcMock).toHaveBeenCalledWith("zvoove_export_record_document_result", expect.objectContaining({ p_source_documents: null }));
  });

  test("a combined PDF sends both sources with side and content hash, in one call", async () => {
    await recordDocumentExportResult({
      ...BASE,
      sourceDocuments: [
        { documentId: "doc-front", side: "front", sha256: "b".repeat(64) },
        { documentId: "doc-back", side: "back", sha256: "c".repeat(64) },
      ],
      combinedContentSha256: "d".repeat(64),
    });

    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock.mock.calls[0][1].p_source_documents).toEqual([
      { document_id: "doc-front", side: "front", sha256: "b".repeat(64), combined_content_sha256: "d".repeat(64) },
      { document_id: "doc-back", side: "back", sha256: "c".repeat(64), combined_content_sha256: "d".repeat(64) },
    ]);
  });
});

describe("recordDocumentExportResult — failure detail", () => {
  test("a list issue is sent as p_failure_detail; without one the argument is omitted", async () => {
    await recordDocumentExportResult({ ...BASE, status: "failed", failureStage: "file_listing", failureDetail: "conflicting_duplicate" });
    expect(rpcMock.mock.calls[0][1]).toMatchObject({ p_failure_detail: "conflicting_duplicate", p_failure_stage: "file_listing" });

    // Without a detail the argument is not sent at all: the call is the 16-argument call, valid before the migration.
    rpcMock.mockClear();
    await recordDocumentExportResult(BASE);
    expect(rpcMock.mock.calls[0][1]).not.toHaveProperty("p_failure_detail");
    expect(Object.keys(rpcMock.mock.calls[0][1]).sort()).toEqual(
      [
        "p_applicant_document_id", "p_applicant_id", "p_claim_token", "p_document_route", "p_error_code", "p_error_http_status",
        "p_failure_stage", "p_file_size_bytes", "p_resolved_resource_id", "p_resolved_resource_type", "p_sha256_checksum", "p_source_documents",
        "p_status", "p_zvoove_contact_db_id", "p_zvoove_contact_id", "p_zvoove_kontakt_id",
      ].sort(),
    );
  });
});

describe("getApplicantDocumentsForExport — carries the side", () => {
  test("front/back are passed through; anything else becomes null", async () => {
    rpcMock.mockResolvedValue({
      data: [
        { requirement_id: "r", document_type: "residence_permit", is_required: true, document_id: "a", status: "verified", side: "front" },
        { requirement_id: "r", document_type: "residence_permit", is_required: true, document_id: "b", status: "verified", side: "back" },
        { requirement_id: "r", document_type: "residence_permit", is_required: true, document_id: "c", status: "verified", side: "weird" },
        { requirement_id: "s", document_type: "school_certificate", is_required: true, document_id: "d", status: "verified" },
      ],
      error: null,
    });

    const rows = await getApplicantDocumentsForExport("app", "Mannheim");

    expect(rows?.map((row) => row.side)).toEqual(["front", "back", null, null]);
  });
});
