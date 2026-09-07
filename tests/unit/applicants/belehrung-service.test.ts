import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

// Isolated from Storage/RPC internals below — this test file controls
// exactly what a "current name" looks like without needing a real
// applicant_profiles row.
const loadPersonalDataDraftMock = vi.fn();
vi.mock("@/lib/applicants/profile-service", () => ({
  loadPersonalDataDraft: (...args: unknown[]) => loadPersonalDataDraftMock(...args),
}));

const generateBelehrungPdfMock = vi.fn();
vi.mock("@/lib/belehrungen/generate-belehrung-pdf", () => ({
  generateBelehrungPdf: (...args: unknown[]) => generateBelehrungPdfMock(...args),
}));

// @/lib/belehrungen/templates is intentionally NOT mocked — it's a
// pure, side-effect-free registry (no I/O), so every test below uses
// the real getCurrentTemplateVersion (currently "2026-08-28-v1" for
// both types) rather than a value that could silently drift from the
// real registry. This is also required for the one test below that
// exercises the real generateBelehrungPdf, since it depends on
// findBelehrungTemplate from this same module.

vi.mock("@/lib/supabase/urls", () => ({
  toPublicStorageUrl: (internalUrl: string) => `https://public.example.invalid${new URL(internalUrl).pathname}`,
}));

// --- Configurable fake Supabase admin client -----------------------
// Every test sets exactly the pieces of state it needs on `db` before
// calling the service; everything else defaults to an empty/successful
// shape. The service now issues exactly one kind of `.from(...)` query
// (applicant_belehrungen) — it no longer queries `applicants` directly
// at all, since create_applicant_belehrung derives recipient_email
// itself (see the migration); `loadPersonalDataDraft` is mocked above
// instead of modeled through this fake client.
//
// The applicant_belehrungen lookup is called up to twice per
// generateOrGetBelehrung call: once for the normal reuse check, and —
// only after an RPC 23505 conflict — a second time to re-select the
// winning row. `issuanceLookupQueue` lets a test script a distinct
// result per call; any call beyond what's queued falls back to
// `db.existingIssuanceRow`/`db.existingIssuanceError`, which is enough
// for every test that only calls the lookup once.

type IssuanceRow = { generated_storage_path: string; generated_at: string; valid_until: string };

type Db = {
  existingIssuanceRow: IssuanceRow | null;
  existingIssuanceError: { code: string } | null;
  storageInfoError: { message: string } | null;
  createSignedUrlResult: { data: { signedUrl: string } | null; error: { message: string; statusCode?: string } | null };
  uploadError: { message: string; statusCode?: string } | null;
  rpcResult: { data: { id: string; generated_at: string }[] | null; error: { code: string } | null };
  removeError: { message: string } | null;
};

let db: Db;
let issuanceLookupQueue: Array<{ row: IssuanceRow | null; error: { code: string } | null }>;
const uploadCalls: { path: string; contentType?: string; upsert?: boolean }[] = [];
const rpcCalls: Record<string, unknown>[] = [];
const removeCalls: string[][] = [];
const issuanceLookupCalls: number[] = [];
const createSignedUrlCalls: number[] = [];

// Far enough in the future that it never collides with "today" under
// either real system time or any faked time this file sets — expiration
// tests override this explicitly.
const FAR_FUTURE_VALID_UNTIL = "2099-01-01";

function resetDb() {
  db = {
    existingIssuanceRow: null,
    existingIssuanceError: null,
    storageInfoError: null,
    createSignedUrlResult: { data: { signedUrl: "http://127.0.0.1:54321/storage/v1/object/sign/xyz" }, error: null },
    uploadError: null,
    rpcResult: {
      data: [{ id: "11111111-1111-1111-1111-111111111111", generated_at: "2026-09-07T12:00:00Z" }],
      error: null,
    },
    removeError: null,
  };
  issuanceLookupQueue = [];
  uploadCalls.length = 0;
  rpcCalls.length = 0;
  removeCalls.length = 0;
  issuanceLookupCalls.length = 0;
  createSignedUrlCalls.length = 0;
}

function makeEqChain(resolve: () => Promise<{ data: IssuanceRow | null; error: { code: string } | null }>) {
  const node = {
    eq: () => node,
    order: () => ({
      limit: () => ({
        maybeSingle: resolve,
      }),
    }),
  };
  return node;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from(table: string) {
      if (table !== "applicant_belehrungen") {
        throw new Error(`unexpected table in test: ${table}`);
      }
      return {
        select: () =>
          makeEqChain(async () => {
            issuanceLookupCalls.push(1);
            const queued = issuanceLookupQueue.shift();
            const result = queued ?? { row: db.existingIssuanceRow, error: db.existingIssuanceError };
            return { data: result.row, error: result.error };
          }),
      };
    },
    storage: {
      from: () => ({
        info: async () =>
          db.storageInfoError ? { data: null, error: db.storageInfoError } : { data: {}, error: null },
        createSignedUrl: async () => {
          createSignedUrlCalls.push(1);
          return db.createSignedUrlResult;
        },
        upload: async (path: string, _bytes: unknown, options: { contentType?: string; upsert?: boolean }) => {
          uploadCalls.push({ path, ...options });
          return { error: db.uploadError };
        },
        remove: async (paths: string[]) => {
          removeCalls.push(paths);
          return { error: db.removeError };
        },
      }),
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, ...args });
      return db.rpcResult;
    },
  }),
}));

// Imports after every vi.mock above (hoisted regardless of textual order, but kept last for clarity).
const { generateOrGetBelehrung, loadBelehrungStatus } = await import("@/lib/applicants/belehrung-service");
const { BelehrungGenerationError } = await import("@/lib/belehrungen/types");

const APPLICANT_ID = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  resetDb();
  loadPersonalDataDraftMock.mockReset();
  generateBelehrungPdfMock.mockReset();
  loadPersonalDataDraftMock.mockResolvedValue({ firstName: "Erika", lastName: "Musterfrau" });
  generateBelehrungPdfMock.mockResolvedValue({
    type: "sicherheitsbelehrung",
    templateVersion: "2026-08-28-v1",
    pdfBytes: Buffer.from("fake-pdf-bytes"),
    sha256: "b".repeat(64),
    generatedAt: new Date("2026-09-07T12:00:00Z"),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("generateOrGetBelehrung — first generation", () => {
  test("generates, uploads, and records a new issuance when none exists", async () => {
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.state.status).toBe("generated");
    expect(result.state.belehrungType).toBe("sicherheitsbelehrung");
    expect(result.signedUrl).toContain("https://public.example.invalid");

    expect(generateBelehrungPdfMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "sicherheitsbelehrung",
        templateVersion: "2026-08-28-v1",
        firstName: "Erika",
        lastName: "Musterfrau",
      }),
    );
  });

  test("generates for folgebelehrung too", async () => {
    generateBelehrungPdfMock.mockResolvedValue({
      type: "folgebelehrung",
      templateVersion: "2026-08-28-v1",
      pdfBytes: Buffer.from("fake-pdf-bytes"),
      sha256: "c".repeat(64),
      generatedAt: new Date(),
    });
    const result = await generateOrGetBelehrung(APPLICANT_ID, "folgebelehrung");
    expect(result.success).toBe(true);
    expect(generateBelehrungPdfMock).toHaveBeenCalledWith(expect.objectContaining({ type: "folgebelehrung" }));
  });

  test("uses server-derived first/last name, never anything from a caller", async () => {
    loadPersonalDataDraftMock.mockResolvedValue({ firstName: "Server", lastName: "Sourced" });
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(generateBelehrungPdfMock).toHaveBeenCalledWith(
      expect.objectContaining({ firstName: "Server", lastName: "Sourced" }),
    );
  });

  test("uploads to the private applicant-documents bucket at the expected path, as application/pdf", async () => {
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0].path).toMatch(new RegExp(`^applicants/${APPLICANT_ID}/belehrungen/[0-9a-f-]+\\.pdf$`));
    expect(uploadCalls[0].contentType).toBe("application/pdf");
    expect(uploadCalls[0].upsert).toBe(false);
  });

  test("stores the exact SHA-256 the generator returned", async () => {
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].p_generated_file_sha256).toBe("b".repeat(64));
  });

  test("passes the pinned current template version to the RPC", async () => {
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(rpcCalls[0].p_template_version).toBe("2026-08-28-v1");
  });

  test("never sends a recipient email to the RPC — create_applicant_belehrung derives it itself", async () => {
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(rpcCalls[0]).not.toHaveProperty("p_recipient_email");
  });

  test("creates a signed URL after a successful issuance", async () => {
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    if (result.success) expect(result.signedUrl).toBeTruthy();
  });
});

describe("generateOrGetBelehrung — reuse rule", () => {
  test("repeated request with unchanged name/type/version reuses the existing artifact — no new generation", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/existing.pdf`,
      generated_at: "2026-09-01T00:00:00Z",
      valid_until: FAR_FUTURE_VALID_UNTIL,
    };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(true);
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
    if (result.success) {
      expect(result.state.status).toBe("generated");
      expect(result.state.generatedAt).toBe("2026-09-01T00:00:00Z");
      expect(result.signedUrl).toBeTruthy();
    }
  });

  test("changed source name (no matching row for the current name) creates a new issuance", async () => {
    // The mocked "existing issuance" lookup itself filters on the
    // current name server-side (real query, not simulated here) — a
    // changed name means no row matches, so db.existingIssuanceRow
    // staying null (the default) is exactly what a real changed-name
    // lookup would also return.
    db.existingIssuanceRow = null;
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    expect(generateBelehrungPdfMock).toHaveBeenCalledTimes(1);
    expect(rpcCalls).toHaveLength(1);
  });

  test("a template-version change is a changed-name-independent trigger for a new issuance (no stale row can match the new pinned version)", async () => {
    // getCurrentTemplateVersion is mocked to always return "2026-08-28-v1"
    // here; a row belonging to an old version would never match the
    // query's own .eq("template_version", ...) filter and therefore
    // never come back as db.existingIssuanceRow — modeled directly since
    // this test file mocks the query result, not a real Postgres filter.
    db.existingIssuanceRow = null;
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    expect(rpcCalls[0].p_template_version).toBe("2026-08-28-v1");
  });
});

describe("generateOrGetBelehrung — expiration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T12:00:00Z"));
  });

  test("unexpired issuance (valid_until >= today) is reused, no new generation", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/existing.pdf`,
      generated_at: "2026-09-01T00:00:00Z",
      valid_until: "2026-09-07", // exactly today — boundary is inclusive
    };
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
    expect(rpcCalls).toHaveLength(0);
  });

  test("expired issuance (valid_until < today) is NOT reused — a fresh issuance is generated instead", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/expired.pdf`,
      generated_at: "2025-08-01T00:00:00Z",
      valid_until: "2026-09-06", // yesterday relative to the faked "today"
    };
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    expect(generateBelehrungPdfMock).toHaveBeenCalledTimes(1);
    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0].path).not.toContain("expired.pdf"); // new path, old row's artifact never touched
  });

  test("the expired historical row's own Storage object is never read, removed, or otherwise touched — no storage.remove call for it", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/expired.pdf`,
      generated_at: "2025-08-01T00:00:00Z",
      valid_until: "2026-09-06",
    };
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(removeCalls).toHaveLength(0);
  });

  test("a new issuance created after expiry gets today's (server-derived) instruction_date", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/expired.pdf`,
      generated_at: "2025-08-01T00:00:00Z",
      valid_until: "2026-09-06",
    };
    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(rpcCalls[0].p_instruction_date).toBe("2026-09-07");
  });

  test("loadBelehrungStatus reports an expired issuance as not_generated, without generating", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/expired.pdf`,
      generated_at: "2025-08-01T00:00:00Z",
      valid_until: "2026-09-06",
    };
    const result = await loadBelehrungStatus(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    if (result.success) expect(result.state.status).toBe("not_generated");
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
  });
});

describe("generateOrGetBelehrung — missing Storage object is an integrity failure, not an absence", () => {
  test("a matching row whose Storage object is missing refuses to generate — generic failure, no new issuance", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/missing.pdf`,
      generated_at: "2026-09-01T00:00:00Z",
      valid_until: FAR_FUTURE_VALID_UNTIL,
    };
    db.storageInfoError = { message: "not found" };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(false);
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
  });

  test("loadBelehrungStatus degrades an artifact_missing row to not_generated for display, without generating", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/missing.pdf`,
      generated_at: "2026-09-01T00:00:00Z",
      valid_until: FAR_FUTURE_VALID_UNTIL,
    };
    db.storageInfoError = { message: "not found" };

    const result = await loadBelehrungStatus(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    if (result.success) expect(result.state.status).toBe("not_generated");
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
  });
});

describe("generateOrGetBelehrung — lookup failure fails closed (never generates on an unknown state)", () => {
  test("a DB error during the reuse lookup refuses to generate — generic failure, no new issuance", async () => {
    db.existingIssuanceError = { code: "XX000" };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(false);
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
  });

  test("loadBelehrungStatus still degrades gracefully to not_generated on the same lookup failure", async () => {
    db.existingIssuanceError = { code: "XX000" };
    const result = await loadBelehrungStatus(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    if (result.success) expect(result.state.status).toBe("not_generated");
  });
});

describe("generateOrGetBelehrung — concurrent duplicate-request conflict (23505)", () => {
  test("ordinary collision: the losing upload is removed, the winner is re-selected and re-signed, and success is returned", async () => {
    // First lookup (before generation) finds nothing reusable; the RPC
    // then reports a 23505 as if a concurrent request won first; the
    // second lookup (conflict recovery's own re-query) finds that
    // winner's row, healthy and reusable.
    issuanceLookupQueue.push(
      { row: null, error: null },
      {
        row: {
          generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/winner.pdf`,
          generated_at: "2026-09-07T12:00:00Z",
          valid_until: FAR_FUTURE_VALID_UNTIL,
        },
        error: null,
      },
    );
    db.rpcResult = { data: null, error: { code: "23505" } };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.state.status).toBe("generated");
      expect(result.state.generatedAt).toBe("2026-09-07T12:00:00Z");
      expect(result.signedUrl).toBeTruthy();
    }
    // the loser's own just-uploaded object was removed...
    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0]).toEqual([uploadCalls[0].path]);
    // ...and only ONE insert was ever attempted — no retry/second write
    expect(rpcCalls).toHaveLength(1);
    expect(issuanceLookupCalls).toHaveLength(2);
  });

  test("a failed cleanup of the losing object is logged but still returns the winner as success", async () => {
    issuanceLookupQueue.push(
      { row: null, error: null },
      {
        row: {
          generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/winner.pdf`,
          generated_at: "2026-09-07T12:00:00Z",
          valid_until: FAR_FUTURE_VALID_UNTIL,
        },
        error: null,
      },
    );
    db.rpcResult = { data: null, error: { code: "23505" } };
    db.removeError = { message: "cleanup also failed" };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.signedUrl).toBeTruthy();
  });

  test("if the winner cannot be found healthy after a conflict, fails generically and never attempts a second insert", async () => {
    issuanceLookupQueue.push(
      { row: null, error: null }, // initial lookup: nothing reusable
      { row: null, error: null }, // conflict re-query: still nothing — genuinely unexpected
    );
    db.rpcResult = { data: null, error: { code: "23505" } };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(false);
    expect(rpcCalls).toHaveLength(1); // never retried the insert
  });

  test("the winning issuance's own Storage object is never removed during conflict recovery", async () => {
    issuanceLookupQueue.push(
      { row: null, error: null },
      {
        row: {
          generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/winner.pdf`,
          generated_at: "2026-09-07T12:00:00Z",
          valid_until: FAR_FUTURE_VALID_UNTIL,
        },
        error: null,
      },
    );
    db.rpcResult = { data: null, error: { code: "23505" } };

    await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0][0]).not.toBe(`applicants/${APPLICANT_ID}/belehrungen/winner.pdf`);
  });
});

describe("generateOrGetBelehrung — failure handling", () => {
  test("generator failure produces no successful issuance — no upload, no RPC call", async () => {
    generateBelehrungPdfMock.mockRejectedValue(
      new BelehrungGenerationError("invalid_input", "applicant text does not fit"),
    );

    const result = await generateOrGetBelehrung(APPLICANT_ID, "folgebelehrung");

    expect(result.success).toBe(false);
    expect(uploadCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
    if (!result.success) {
      expect(result.error).not.toContain("applicant text does not fit"); // generic, no internal reason leaked
      expect(result.error).not.toContain("Erika");
    }
  });

  test("a real Folgebelehrung long-name rejection (Ticket 2's known fail-closed path) surfaces as a controlled generic failure, never a raw throw/500", async () => {
    // Delegates to the REAL generateBelehrungPdf for this one test (every
    // other test in this file mocks it) — proves the actual Ticket 2
    // fail-closed behavior propagates through this service cleanly, not
    // just a simulated rejection. "Wolfgang Schwarzenegger" is the exact
    // real name Ticket 2's own investigation measured as exceeding the
    // Folgebelehrung field's width even at the minimum font size.
    const actual = await vi.importActual<typeof import("@/lib/belehrungen/generate-belehrung-pdf")>(
      "@/lib/belehrungen/generate-belehrung-pdf",
    );

    // Confirmed independently, outside the service, that this specific
    // input really does hit Ticket 2's shrink-to-fit rejection (and not
    // some unrelated failure) — vi.importActual's isolated module
    // instance means `instanceof BelehrungGenerationError` inside
    // belehrung-service.ts's own catch block cannot reliably recognize
    // this particular thrown error (a test-harness artifact of mixing
    // importActual with the mocked module graph, not a production
    // concern — the real app only ever imports this module one way).
    await expect(
      actual.generateBelehrungPdf({
        type: "folgebelehrung",
        templateVersion: "2026-08-28-v1",
        firstName: "Wolfgang",
        lastName: "Schwarzenegger",
        instructionDate: "2026-09-07",
      }),
    ).rejects.toMatchObject({ reason: "invalid_input" });

    generateBelehrungPdfMock.mockImplementation(actual.generateBelehrungPdf);
    loadPersonalDataDraftMock.mockResolvedValue({ firstName: "Wolfgang", lastName: "Schwarzenegger" });

    const result = await generateOrGetBelehrung(APPLICANT_ID, "folgebelehrung");

    expect(result.success).toBe(false);
    expect(uploadCalls).toHaveLength(0); // never reached Storage — refused at generation
    expect(rpcCalls).toHaveLength(0);
    if (!result.success) {
      expect(result.error).toBe(
        "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
      );
      expect(result.error).not.toContain("Wolfgang");
      expect(result.error).not.toContain("Schwarzenegger");
    }
  });

  test("Storage upload failure does not leave a false successful issuance — no RPC call is made", async () => {
    db.uploadError = { message: "boom" };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(false);
    expect(rpcCalls).toHaveLength(0);
  });

  test("DB (RPC) failure after a successful upload triggers compensation: the orphaned Storage object is removed", async () => {
    db.rpcResult = { data: null, error: { code: "XX000" } };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(false);
    expect(uploadCalls).toHaveLength(1);
    expect(removeCalls).toHaveLength(1);
    expect(removeCalls[0]).toEqual([uploadCalls[0].path]);
  });

  test("a compensation (remove) failure is logged but still returns a clean generic failure, not a crash", async () => {
    db.rpcResult = { data: null, error: { code: "XX000" } };
    db.removeError = { message: "remove also failed" };

    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).not.toContain("remove also failed");
    }
  });

  test("missing personal data (name not yet filled in) fails generically rather than calling the generator with empty names", async () => {
    loadPersonalDataDraftMock.mockResolvedValue({ firstName: null, lastName: null });
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(false);
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
  });

  test("error message never contains the applicant's name or email", async () => {
    generateBelehrungPdfMock.mockRejectedValue(new BelehrungGenerationError("invalid_input", "boom"));
    loadPersonalDataDraftMock.mockResolvedValue({ firstName: "VerySecretFirstName", lastName: "VerySecretLastName" });
    const result = await generateOrGetBelehrung(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).not.toContain("VerySecretFirstName");
      expect(result.error).not.toContain("VerySecretLastName");
      expect(result.error).not.toContain("erika@example.invalid");
    }
  });
});

describe("loadBelehrungStatus — read-only, never generates, never mints a signed URL", () => {
  test("returns not_generated when no issuance exists, without calling the generator", async () => {
    const result = await loadBelehrungStatus(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    if (result.success) expect(result.state.status).toBe("not_generated");
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
    expect(uploadCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
  });

  test("returns generated status for a reusable issuance, but never a signed URL", async () => {
    db.existingIssuanceRow = {
      generated_storage_path: `applicants/${APPLICANT_ID}/belehrungen/existing.pdf`,
      generated_at: "2026-09-01T00:00:00Z",
      valid_until: FAR_FUTURE_VALID_UNTIL,
    };
    const result = await loadBelehrungStatus(APPLICANT_ID, "sicherheitsbelehrung");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.state.status).toBe("generated");
      expect(result.state).not.toHaveProperty("signedUrl");
    }
    expect(generateBelehrungPdfMock).not.toHaveBeenCalled();
    // no signed URL was ever requested for a status-only check
    expect(createSignedUrlCalls).toHaveLength(0);
  });
});
