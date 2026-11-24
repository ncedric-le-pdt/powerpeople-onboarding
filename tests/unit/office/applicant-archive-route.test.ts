import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));

const { POST } = await import("@/app/api/internal/applicant-archive/run/route");

const req = (auth?: string) =>
  new Request("http://localhost/api/internal/applicant-archive/run", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
  });

beforeEach(() => {
  rpc.mockReset();
  process.env.APPLICANT_ARCHIVE_CRON_SECRET = "s3cret-value";
});

describe("applicant archive cron route", () => {
  test("503 when no secret is configured, without touching the database", async () => {
    delete process.env.APPLICANT_ARCHIVE_CRON_SECRET;
    expect((await POST(req("Bearer x"))).status).toBe(503);
    expect(rpc).not.toHaveBeenCalled();
  });

  test.each([undefined, "Bearer wrong", "s3cret-value", "Bearer s3cret-valuE"])("401 for %s", async (auth) => {
    expect((await POST(req(auth))).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  test("runs the bounded job, then the routing step, and answers counts only", async () => {
    rpc.mockImplementation(async (name: string) =>
      name === "internal_run_applicant_lifecycle_routing"
        ? { data: [{ run_id: "r2", mode: "evaluate", evaluated: 2, routed: 0, skipped_in_flight: 0, skipped_other: 0, failed: 0 }], error: null }
        : { data: [{ run_id: "r", mode: "evaluate", evaluated: 3, archived: 0, skipped_in_flight: 1, skipped_other: 0, failed: 0 }], error: null },
    );
    const response = await POST(req("Bearer s3cret-value"));
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("internal_run_applicant_auto_archive", { p_batch_size: 100 });
    expect(rpc).toHaveBeenCalledWith("internal_run_applicant_lifecycle_routing", { p_batch_size: 100 });
    expect(await response.json()).toEqual({
      routing: { mode: "evaluate", evaluated: 2, routed: 0, skippedInFlight: 0, skippedOther: 0, failed: 0 },
      mode: "evaluate",
      evaluated: 3,
      archived: 0,
      skippedInFlight: 1,
      skippedOther: 0,
      failed: 0,
    });
  });

  test("a failing routing step never hides the archive result", async () => {
    rpc.mockImplementation(async (name: string) =>
      name === "internal_run_applicant_lifecycle_routing"
        ? { data: null, error: { code: "XX000" } }
        : { data: [{ run_id: "r", mode: "archive", evaluated: 1, archived: 1, skipped_in_flight: 0, skipped_other: 0, failed: 0 }], error: null },
    );
    const response = await POST(req("Bearer s3cret-value"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ routing: null, archived: 1 });
  });

  test("500 with a generic message when the database call fails", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "XX000", message: "secret detail" } });
    const response = await POST(req("Bearer s3cret-value"));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret detail");
  });
});
