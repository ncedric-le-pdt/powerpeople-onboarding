import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { openMock, setMock, redirectMock } = vi.hoisted(() => ({
  openMock: vi.fn(),
  setMock: vi.fn(),
  redirectMock: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
}));
vi.mock("@/lib/belehrungen/portal-service", () => ({ openPortalSession: openMock }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: setMock }) }));
vi.mock("next/navigation", () => ({ redirect: redirectMock }));

import { startPortalAction } from "@/app/belehrungen/start/[token]/actions";

beforeEach(() => {
  [openMock, setMock].forEach((m) => m.mockReset());
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.invalid";
});

describe("startPortalAction", () => {
  test("sets an HttpOnly, Secure, path-scoped session cookie and redirects without the token", async () => {
    const expiresAt = new Date("2099-01-01T00:00:00Z");
    openMock.mockResolvedValue({ outcome: "created", sessionId: "SESSION-ID", expiresAt });
    await expect(startPortalAction("RAW-TOKEN")).rejects.toThrow("REDIRECT:/belehrungen");

    expect(setMock).toHaveBeenCalledWith("pp_belehrungen_session", "SESSION-ID", {
      httpOnly: true, secure: true, sameSite: "lax", path: "/belehrungen", expires: expiresAt,
    });
    expect(redirectMock.mock.calls.flat().join()).not.toContain("RAW-TOKEN");
  });

  test.each([
    ["expired", "abgelaufen"],
    ["invalid", "ungueltig"],
  ])("a %s link sets no cookie and gets a neutral message", async (outcome, reason) => {
    openMock.mockResolvedValue({ outcome });
    await expect(startPortalAction("T")).rejects.toThrow(`REDIRECT:/belehrungen/ungueltig?grund=${reason}`);
    expect(setMock).not.toHaveBeenCalled();
  });

  test("a database failure is a neutral error, not a crash page", async () => {
    openMock.mockRejectedValue(new Error("db down"));
    await expect(startPortalAction("T")).rejects.toThrow("REDIRECT:/belehrungen/ungueltig?grund=fehler");
  });
});
