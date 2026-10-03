import { describe, expect, test, vi, beforeEach } from "vitest";
import {
  PORTAL_SESSION_COOKIE_NAMES,
  portalCookieOptions,
  portalForPathname,
} from "@/lib/supabase/portal";

describe("portal session cookie names", () => {
  test("Office and Lohn use different, fixed cookie names", () => {
    expect(PORTAL_SESSION_COOKIE_NAMES.office).toBe("sb-office-auth-token");
    expect(PORTAL_SESSION_COOKIE_NAMES.lohn).toBe("sb-lohn-auth-token");
    expect(PORTAL_SESSION_COOKIE_NAMES.office).not.toBe(PORTAL_SESSION_COOKIE_NAMES.lohn);
    // Neither is a prefix of the other, so chunk cookies ("<name>.0") of
    // one portal can never be mistaken for the other's.
    expect(PORTAL_SESSION_COOKIE_NAMES.office.startsWith(PORTAL_SESSION_COOKIE_NAMES.lohn)).toBe(false);
    expect(PORTAL_SESSION_COOKIE_NAMES.lohn.startsWith(PORTAL_SESSION_COOKIE_NAMES.office)).toBe(false);
  });

  test("portalCookieOptions maps a portal to its cookie name", () => {
    expect(portalCookieOptions("office")).toEqual({ name: "sb-office-auth-token" });
    expect(portalCookieOptions("lohn")).toEqual({ name: "sb-lohn-auth-token" });
  });
});

describe("portalForPathname", () => {
  test.each([
    ["/office", "office"],
    ["/office/login", "office"],
    ["/office/applicants/123", "office"],
    ["/lohn", "lohn"],
    ["/lohn/login", "lohn"],
    ["/lohn/exported", "lohn"],
  ])("%s -> %s", (pathname, portal) => {
    expect(portalForPathname(pathname)).toBe(portal);
  });

  test.each(["/", "/start", "/onboarding/abc", "/officefoo", "/lohnx/login", "/api/internal/x", "/x/office"])(
    "%s belongs to no portal",
    (pathname) => {
      expect(portalForPathname(pathname)).toBeNull();
    },
  );
});

// ---------------------------------------------------------------------
// The server client and the proxy must each hand the portal's cookie name
// to @supabase/ssr — that is the whole isolation mechanism.
// ---------------------------------------------------------------------

const createServerClientMock = vi.fn();
vi.mock("@supabase/ssr", () => ({
  createServerClient: (...args: unknown[]) => createServerClientMock(...args),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [], set: () => undefined }),
}));

describe("createClient(portal)", () => {
  beforeEach(() => {
    createServerClientMock.mockReset();
    createServerClientMock.mockReturnValue({ auth: {} });
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "publishable";
    delete process.env.SUPABASE_INTERNAL_URL;
  });

  test.each([
    ["office", "sb-office-auth-token"],
    ["lohn", "sb-lohn-auth-token"],
  ] as const)("%s client uses the %s cookie", async (portal, cookieName) => {
    const { createClient } = await import("@/lib/supabase/server");
    await createClient(portal);
    expect(createServerClientMock).toHaveBeenCalledTimes(1);
    const options = createServerClientMock.mock.calls[0][2];
    expect(options.cookieOptions).toEqual({ name: cookieName });
  });
});

describe("proxy", () => {
  beforeEach(() => {
    createServerClientMock.mockReset();
    createServerClientMock.mockReturnValue({
      auth: { getUser: async () => ({ data: { user: null }, error: null }) },
    });
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "publishable";
  });

  async function run(pathname: string) {
    const { NextRequest } = await import("next/server");
    const { proxy } = await import("@/proxy");
    return proxy(new NextRequest(`http://localhost${pathname}`));
  }

  test("/office requests use only the Office cookie and redirect to the Office login", async () => {
    const response = await run("/office/applicants");
    expect(createServerClientMock.mock.calls[0][2].cookieOptions).toEqual({ name: "sb-office-auth-token" });
    expect(new URL(response.headers.get("location")!).pathname).toBe("/office/login");
  });

  test("/lohn requests use only the Lohn cookie and redirect to the Lohn login", async () => {
    const response = await run("/lohn/exported");
    expect(createServerClientMock.mock.calls[0][2].cookieOptions).toEqual({ name: "sb-lohn-auth-token" });
    expect(new URL(response.headers.get("location")!).pathname).toBe("/lohn/login");
  });

  test("login pages are not redirected", async () => {
    expect((await run("/office/login")).headers.get("location")).toBeNull();
    expect((await run("/lohn/login")).headers.get("location")).toBeNull();
  });

  test("a path outside both portals never touches a session", async () => {
    const response = await run("/start");
    expect(createServerClientMock).not.toHaveBeenCalled();
    expect(response.headers.get("location")).toBeNull();
  });
});
