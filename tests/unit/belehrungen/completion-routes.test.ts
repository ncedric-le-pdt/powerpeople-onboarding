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
vi.mock("@/lib/belehrungen/completion/service", () => ({
  getOfficeCompletionDownload: officeDownload,
  getLohnCompletionDownload: lohnDownload,
  runCompletionRecovery: recovery,
}));

const { GET: officeGet } = await import("@/app/office/(dashboard)/belehrungen/[applicantId]/completion/route");
const { GET: lohnGet } = await import("@/app/lohn/(dashboard)/applicants/[applicantId]/belehrung-completion/route");
const { POST: cron } = await import("@/app/api/internal/belehrung-completion-documents/run/route");

const ID = "11111111-1111-4111-8111-111111111111";
const BYTES = Buffer.from("%PDF-1.7 test");
const ctx = (applicantId = ID) => ({ params: Promise.resolve({ applicantId }) });
const req = (query = "") => new Request(`http://localhost/x${query}`);

beforeEach(() => {
  vi.resetAllMocks();
  verifyOffice.mockResolvedValue({ valid: true, userId: "office-1", branch: "Mannheim" });
  verifyLohn.mockResolvedValue({ valid: true, userId: "lohn-1", branch: "Mannheim" });
  officeDownload.mockResolvedValue({ status: "ok", bytes: BYTES, filename: "Belehrungsnachweis_2026-11-10.pdf" });
  lohnDownload.mockResolvedValue({ status: "ok", bytes: BYTES, filename: "Belehrungsnachweis_2026-11-10.pdf" });
});

describe.each([
  ["Office", officeGet, verifyOffice, officeDownload, [ID, "Mannheim"]],
  ["Lohn", lohnGet, verifyLohn, lohnDownload, ["lohn-1", ID]],
] as const)("%s completion route", (_name, handler, verify, download, args) => {
  test("serves the verified PDF with strict headers; ?download=1 is an attachment", async () => {
    const response = await handler(req(), ctx());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="Belehrungsnachweis_2026-11-10.pdf"');
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(download).toHaveBeenCalledWith(...args);
    const attachment = await handler(req("?download=1"), ctx());
    expect(attachment.headers.get("content-disposition")).toContain("attachment");
  });

  test("unauthorized is 401 and nothing is read; malformed id is 404", async () => {
    verify.mockResolvedValue({ valid: false });
    expect((await handler(req(), ctx())).status).toBe(401);
    verify.mockResolvedValue({ valid: true, userId: "u", branch: "Mannheim" });
    expect((await handler(req(), ctx("nope"))).status).toBe(404);
    expect(download).not.toHaveBeenCalled();
  });

  test.each([
    ["not_found", 404],
    ["not_ready", 409],
    ["unavailable", 502],
  ])("%s maps to %i", async (status, code) => {
    download.mockResolvedValue({ status });
    expect((await handler(req(), ctx())).status).toBe(code);
  });
});

describe("completion recovery route", () => {
  const post = (auth?: string) =>
    cron(new Request("http://localhost/run", { method: "POST", headers: auth ? { authorization: auth } : {} }));

  test("503 without configured secret, 401 with a wrong one, runs with the right one", async () => {
    delete process.env.BELEHRUNG_COMPLETION_CRON_SECRET;
    expect((await post("Bearer x")).status).toBe(503);
    process.env.BELEHRUNG_COMPLETION_CRON_SECRET = "s3cret";
    expect((await post("Bearer wrong!")).status).toBe(401);
    expect((await post()).status).toBe(401);
    expect(recovery).not.toHaveBeenCalled();
    recovery.mockResolvedValue({ due: 1, finalized: 1, failed: 0, skipped: 0 });
    const ok = await post("Bearer s3cret");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ due: 1, finalized: 1, failed: 0, skipped: 0 });
    delete process.env.BELEHRUNG_COMPLETION_CRON_SECRET;
  });
});
