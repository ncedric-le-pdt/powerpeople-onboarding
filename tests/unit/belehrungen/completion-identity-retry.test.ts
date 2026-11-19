import { beforeEach, describe, expect, test, vi } from "vitest";

// The Office retry when the completion document cannot be built because no Personalnummer is available:
// the closed code reaches Office as a dedicated, honest message, and nothing is rendered or uploaded.
// Database and storage are faked; the real database path is covered by the integration test.

vi.mock("server-only", () => ({}));

const calls: string[] = [];
let sourcePersonalnummer: string | null = null;

const rpc = vi.fn(async (name: string, args?: Record<string, unknown>) => {
  calls.push(name);
  switch (name) {
    case "office_get_belehrung_completion_document":
      return {
        data: [
          {
            state: "failed",
            document_id: "d0000000-0000-4000-8000-000000000001",
            submission_id: "50000000-0000-4000-8000-000000000001",
            submitted_at: "2026-11-10T14:30:00Z",
            generated_at: null,
            byte_size: null,
            pdf_sha256: null,
            storage_path: null,
            attempt_count: 1,
            last_error_code: "identity_unavailable",
            lease_expired: false,
          },
        ],
        error: null,
      };
    case "claim_belehrung_completion_document":
      return { data: [{ outcome: "claimed", document_id: "d0000000-0000-4000-8000-000000000001", claim_token: "c0000000-0000-4000-8000-000000000001" }], error: null };
    case "get_belehrung_completion_source":
      return {
        data: [
          {
            submission_id: args?.p_submission_id,
            applicant_id: "a0000000-0000-4000-8000-000000000001",
            first_name: "Maria",
            last_name: "Mustermann",
            personalnummer: sourcePersonalnummer,
            personalnummer_source: sourcePersonalnummer ? "external_payroll_employee_number" : null,
            submitted_at: "2026-11-10T14:30:00Z",
            confirmation_text_version: "v1",
            confirmation_text: "x",
            stages: [],
          },
        ],
        error: null,
      };
    case "fail_belehrung_completion_document":
      return { data: true, error: null };
    default:
      return { data: null, error: { code: "UNEXPECTED", message: name } };
  }
});
const upload = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc, storage: { from: () => ({ upload, download: vi.fn(), remove: vi.fn() }) } }),
}));

const service = await import("@/lib/belehrungen/completion/service");

describe("Office retry without a usable Personalnummer", () => {
  beforeEach(() => {
    calls.length = 0;
    upload.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  test.each([["null", null], ["blank", "   "]])("%s: dedicated message, closed code recorded, nothing uploaded, nothing finalized", async (_n, value) => {
    sourcePersonalnummer = value;
    const result = await service.retryOfficeCompletionGeneration("a0000000-0000-4000-8000-000000000001", "Mannheim");
    expect(result).toEqual({ success: false, error: expect.stringContaining("Personalnummer") });
    expect(upload).not.toHaveBeenCalled();
    expect(calls).toContain("fail_belehrung_completion_document");
    expect(calls.some((c) => c.startsWith("finalize_belehrung_completion_document"))).toBe(false);
    const failCall = rpc.mock.calls.find(([name]) => name === "fail_belehrung_completion_document");
    expect(failCall?.[1]).toMatchObject({ p_error_code: "identity_unavailable" });
  });
});
