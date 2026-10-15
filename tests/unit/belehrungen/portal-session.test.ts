import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: getMock }) }));

import {
  PORTAL_SESSION_COOKIE,
  generatePortalSessionId,
  hashPortalSessionId,
  portalCookieSecure,
  readPortalSessionHash,
} from "@/lib/belehrungen/portal-session";

beforeEach(() => getMock.mockReset());

describe("portal session identifiers", () => {
  test("are long, random and unique, and only their SHA-256 is ever used downstream", () => {
    const ids = new Set(Array.from({ length: 50 }, generatePortalSessionId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id.length).toBeGreaterThanOrEqual(43);
    const hash = hashPortalSessionId("abc");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain("abc");
  });

  test("the cookie value is read as a hash, never returned raw; garbage is ignored", async () => {
    const id = generatePortalSessionId();
    getMock.mockReturnValue({ value: id });
    expect(getMock).not.toHaveBeenCalled();
    await expect(readPortalSessionHash()).resolves.toBe(hashPortalSessionId(id));
    expect(getMock).toHaveBeenCalledWith(PORTAL_SESSION_COOKIE);

    for (const value of [undefined, "", "short", "x".repeat(101)]) {
      getMock.mockReturnValue(value === undefined ? undefined : { value });
      await expect(readPortalSessionHash()).resolves.toBeNull();
    }
  });

  test("the cookie is Secure whenever the app is served over https", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example.invalid";
    expect(portalCookieSecure()).toBe(true);
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    expect(portalCookieSecure()).toBe(false);
  });
});
