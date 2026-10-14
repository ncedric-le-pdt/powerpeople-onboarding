import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { verifyOffice, verifyLohn, officeDownload, lohnDownload, recovery } = vi.hoisted(() => ({
  verifyOffice: vi.fn(),
  verifyLohn: vi.fn(),
  officeDownload: vi.fn(),
  lohnDownload: vi.fn(),
  recovery: vi.fn(),
}));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verifyOffice }));
vi.mock("@/lib/lohn/session", () => ({ verifyLohnSession: verifyLohn }));
vi.mock("@/lib/office/submission-receipt-service", () => ({ getOfficeReceiptDownload: officeDownload }));
vi.mock("@/lib/lohn/submission-receipt-service", () => ({ getLohnReceiptDownload: lohnDownload }));
vi.mock("@/lib/receipt/receipt-service", () => ({ runReceiptRecovery: recovery }));

const { GET: officeGet } = await import("@/app/office/(dashboard)/applicants/[applicantId]/receipt/route");
const { GET: lohnGet } = await import("@/app/lohn/(dashboard)/applicants/[applicantId]/receipt/route");
const { POST: cron } = await import("@/app/api/internal/submission-receipts/run/route");

const ID = "11111111-1111-4111-8111-111111111111";
const BYTES = Buffer.from("%PDF-1.7 test");
const ctx = (applicantId = ID) => ({ params: Promise.resolve({ applicantId }) });
const req = (query = "") => new Request(`http://localhost/receipt${query}`);

beforeEach(() => {
  vi.resetAllMocks();
  verifyOffice.mockResolvedValue({ valid: true, userId: "office-1", branch: "Mannheim" });
  verifyLohn.mockResolvedValue({ valid: true, userId: "lohn-1", branch: "Mannheim" });
  officeDownload.mockResolvedValue({ status: "ok", bytes: BYTES, filename: "Einreichungsnachweis_2026-10-14.pdf" });
  lohnDownload.mockResolvedValue({ status: "ok", bytes: BYTES, filename: "Einreichungsnachweis_2026-10-14.pdf" });
});

describe.each([
  ["Office", officeGet, verifyOffice, officeDownload, "Mannheim"],
  ["Lohn", lohnGet, verifyLohn, lohnDownload, "lohn-1"],
] as const)("%s receipt route", (_name, handler, verify, download, firstArg) => {
  test("serves the verified PDF inline with strict, non-cacheable, sandboxed headers", async () => {
    const response = await handler(req(), ctx());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="Einreichungsnachweis_2026-10-14.pdf"');
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(download).toHaveBeenCalledWith(...(_name === "Office" ? [ID, firstArg] : [firstArg, ID]));
  });

  test("?download=1 serves an attachment", async () => {
    const response = await handler(req("?download=1"), ctx());
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="Einreichungsnachweis_2026-10-14.pdf"');
  });

  test("an unauthenticated or unauthorized caller gets 401 and nothing is read", async () => {
    verify.mockResolvedValue({ valid: false });
    const response = await handler(req(), ctx());
    expect(response.status).toBe(401);
    expect(download).not.toHaveBeenCalled();
  });

  test("a malformed applicant id is 404 before any lookup", async () => {
    const response = await handler(req(), ctx("not-a-uuid"));
    expect(response.status).toBe(404);
    expect(download).not.toHaveBeenCalled();
  });

  test.each([
    ["not_found", 404],
    ["not_ready", 409],
    ["unavailable", 502],
  ])("%s maps to %i without any receipt details", async (status, code) => {
    download.mockResolvedValue({ status });
    const response = await handler(req(), ctx());
    expect(response.status).toBe(code);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(JSON.stringify(await response.json())).not.toMatch(/storage|sha|path|applicant/i);
  });
});

describe("recovery route", () => {
  const call = (auth?: string) =>
    cron(new Request("http://localhost/api/internal/submission-receipts/run", { method: "POST", headers: auth ? { authorization: auth } : {} }));

  test("is not configured without its secret", async () => {
    vi.stubEnv("SUBMISSION_RECEIPT_CRON_SECRET", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call("Bearer x")).status).toBe(503);
    expect(recovery).not.toHaveBeenCalled();
  });

  test("rejects a missing or wrong bearer secret", async () => {
    vi.stubEnv("SUBMISSION_RECEIPT_CRON_SECRET", "right-secret");
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong-secret")).status).toBe(401);
    expect((await call("right-secret")).status).toBe(401);
    expect(recovery).not.toHaveBeenCalled();
  });

  test("is POST-only and takes no parameters: no GET handler, no batch size from the caller", async () => {
    const mod = await import("@/app/api/internal/submission-receipts/run/route");
    expect(Object.keys(mod).filter((k) => ["GET", "PUT", "PATCH", "DELETE"].includes(k))).toEqual([]);
    vi.stubEnv("SUBMISSION_RECEIPT_CRON_SECRET", "right-secret");
    recovery.mockResolvedValue({ due: 0, finalized: 0, failed: 0, skipped: 0 });
    await cron(new Request("http://localhost/x?limit=100000", { method: "POST", headers: { authorization: "Bearer right-secret" } }));
    expect(recovery).toHaveBeenCalledWith();
  });

  test("the secret is never logged or echoed, and overlapping runs each answer independently", async () => {
    vi.stubEnv("SUBMISSION_RECEIPT_CRON_SECRET", "right-secret");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    recovery.mockResolvedValue({ due: 1, finalized: 1, failed: 0, skipped: 0 });
    const [a, b, bad] = await Promise.all([call("Bearer right-secret"), call("Bearer right-secret"), call("Bearer wrong-secret")]);
    expect([a.status, b.status, bad.status]).toEqual([200, 200, 401]);
    expect(recovery).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls) + JSON.stringify(await bad.json())).not.toContain("right-secret");
  });

  test("runs the sweep for the right secret and returns counts only", async () => {
    vi.stubEnv("SUBMISSION_RECEIPT_CRON_SECRET", "right-secret");
    recovery.mockResolvedValue({ due: 3, finalized: 2, failed: 1, skipped: 0 });
    const response = await call("Bearer right-secret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ due: 3, finalized: 2, failed: 1, skipped: 0 });
  });
});
