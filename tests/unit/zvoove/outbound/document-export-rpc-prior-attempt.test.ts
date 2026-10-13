import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { fromMock } = vi.hoisted(() => ({ fromMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: fromMock, rpc: vi.fn() }) }));

import { hasPriorUploadAttempt } from "@/lib/zvoove/outbound/document-export-rpc";

const KEY = {
  applicantDocumentId: "doc-1",
  sha256Checksum: "a".repeat(64),
  resolvedResourceType: "candidate" as const,
  resolvedResourceId: "100007136",
  documentRoute: "AE",
};

function rows(data: unknown, error: { code: string } | null = null) {
  const builder: Record<string, unknown> = {};
  builder.select = () => builder;
  builder.eq = () => builder;
  builder.neq = () => Promise.resolve({ data, error });
  fromMock.mockReturnValue(builder);
}

beforeEach(() => {
  fromMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("hasPriorUploadAttempt — decides whether a retry must first look in Zvoove", () => {
  test("no earlier non-success row: a first attempt, no check needed", async () => {
    rows([]);
    expect(await hasPriorUploadAttempt(KEY)).toBe(false);
  });

  test.each([
    ["an unresolved uncertain row", { status: "reconciliation_required", failure_stage: null, reconciliation_outcome: null }],
    ["a failure at the upload stage", { status: "failed", failure_stage: "file_upload", reconciliation_outcome: null }],
    ["a failure at the read-back stage", { status: "failed", failure_stage: "file_readback", reconciliation_outcome: null }],
    ["a row released by an Office attestation", { status: "failed", failure_stage: null, reconciliation_outcome: "attested_absent" }],
    ["a row released by the old manual function era (outcome set)", { status: "failed", failure_stage: null, reconciliation_outcome: "adopted_existing" }],
  ])("%s -> a check is required", async (_label, row) => {
    rows([row]);
    expect(await hasPriorUploadAttempt(KEY)).toBe(true);
  });

  test.each(["contact_lookup", "contact_create", "file_listing", "precheck", null])(
    "a clean failure before any upload (stage %s) needs no check",
    async (stage) => {
      rows([{ status: "failed", failure_stage: stage, reconciliation_outcome: null }]);
      expect(await hasPriorUploadAttempt(KEY)).toBe(false);
    },
  );

  test("a lookup error fails CLOSED: treated as 'may have uploaded', so the check runs and an unreadable Zvoove blocks the upload", async () => {
    rows(null, { code: "XX000" });
    expect(await hasPriorUploadAttempt(KEY)).toBe(true);
  });
});
