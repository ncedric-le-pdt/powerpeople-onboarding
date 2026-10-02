import { beforeEach, describe, expect, test, vi } from "vitest";
import { loadApplicantDocumentsDraft } from "@/lib/applicants/document-service";

// A document version Lohn rejected after Office verified it stays
// 'verified' in the database; the applicant-facing draft must present it
// as a rejected document that can be replaced.

vi.mock("server-only", () => ({}));

const tables: Record<string, { data: unknown; error: { code: string } | null }> = {};

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: (name: string) => {
      if (name === "seed_applicant_document_requirements") return Promise.resolve({ data: [{ requirement_id: "req-1" }], error: null });
      if (name === "get_document_completion")
        return Promise.resolve({ data: [{ required_count: 1, completed_required_count: 0, is_complete: false }], error: null });
      return Promise.resolve({ data: [{ requirement_id: "req-1" }], error: null });
    },
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "eq", "in", "order"]) chain[method] = () => chain;
      chain.then = (resolve: (value: unknown) => unknown) => resolve(tables[table]);
      return chain;
    },
  }),
}));

const REQUIREMENT = {
  id: "req-1",
  document_type: "infection_protection_instruction",
  is_required: true,
  reason: null,
  due_at: null,
  satisfied_at: null,
  max_files: 1,
};

function documentRow(status: string) {
  return {
    id: "doc-1",
    requirement_id: "req-1",
    document_type: "infection_protection_instruction",
    storage_path: "p",
    original_filename: "a.png",
    mime_type: "image/png",
    file_size: 10,
    status,
    uploaded_at: "2026-10-01T10:00:00Z",
    verified_at: "2026-10-02T10:00:00Z",
    rejected_at: null,
    rejection_reason: null,
  };
}

describe("loadApplicantDocumentsDraft — Lohn-rejected versions", () => {
  beforeEach(() => {
    tables.applicant_document_requirements = { data: [REQUIREMENT], error: null };
  });

  test("a verified version with a Lohn rejection is presented as rejected, with Lohn's reason", async () => {
    tables.applicant_documents = { data: [documentRow("verified")], error: null };
    tables.lohn_document_checks = {
      data: [{ applicant_document_id: "doc-1", rejection_reason: "Unleserlich", checked_at: "2026-10-03T08:00:00Z" }],
      error: null,
    };

    const draft = await loadApplicantDocumentsDraft("applicant-1");

    expect(draft?.documents[0]).toMatchObject({
      status: "rejected",
      rejectionReason: "Unleserlich",
      rejectedAt: "2026-10-03T08:00:00Z",
    });
  });

  test("a verified version without a Lohn rejection stays verified", async () => {
    tables.applicant_documents = { data: [documentRow("verified")], error: null };
    tables.lohn_document_checks = { data: [], error: null };

    const draft = await loadApplicantDocumentsDraft("applicant-1");

    expect(draft?.documents[0]).toMatchObject({ status: "verified", rejectionReason: null });
  });

  test("a superseded version is never re-labelled, even if it was Lohn-rejected", async () => {
    tables.applicant_documents = { data: [documentRow("superseded")], error: null };
    tables.lohn_document_checks = {
      data: [{ applicant_document_id: "doc-1", rejection_reason: "Unleserlich", checked_at: "2026-10-03T08:00:00Z" }],
      error: null,
    };

    const draft = await loadApplicantDocumentsDraft("applicant-1");

    expect(draft?.documents[0].status).toBe("superseded");
  });

  test("a failed Lohn-rejection lookup fails the load (never silently shows 'verified')", async () => {
    tables.applicant_documents = { data: [documentRow("verified")], error: null };
    tables.lohn_document_checks = { data: null, error: { code: "XX000" } };

    expect(await loadApplicantDocumentsDraft("applicant-1")).toBeNull();
  });
});
