import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/belehrungen/jobs-service", () => ({ runBelehrungenJobs: run }));

const { POST } = await import("@/app/api/internal/belehrungen/run/route");
const call = (auth?: string) =>
  POST(new Request("http://localhost/api/internal/belehrungen/run", { method: "POST", headers: auth ? { authorization: auth } : {} }));

beforeEach(() => {
  run.mockReset().mockResolvedValue({ mode: "off", due: 0 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("belehrungen jobs route", () => {
  test("503 without a configured secret, nothing runs", async () => {
    vi.stubEnv("BELEHRUNGEN_JOBS_CRON_SECRET", "");
    expect((await call("Bearer x")).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  test("401 for a missing or wrong secret, nothing runs", async () => {
    vi.stubEnv("BELEHRUNGEN_JOBS_CRON_SECRET", "right-secret");
    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong-secret")).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  test("runs and returns the summary for the right secret", async () => {
    vi.stubEnv("BELEHRUNGEN_JOBS_CRON_SECRET", "right-secret");
    const response = await call("Bearer right-secret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ mode: "off", due: 0 });
    expect(run).toHaveBeenCalledOnce();
  });
});
