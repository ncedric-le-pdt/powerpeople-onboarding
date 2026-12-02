import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { AuthApiError, AuthSessionMissingError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, test, vi } from "vitest";

const { getUser, getSession, membership } = vi.hoisted(() => ({
  getUser: vi.fn(),
  getSession: vi.fn(),
  membership: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getUser, getSession } }) }));
vi.mock("@/lib/lohn/authorization", () => ({ checkLohnAuthorization: membership }));

import { resolveLohnUser, verifyLohnSession } from "@/lib/lohn/session";

// SEC-01-HF: the user object stored in the session cookie is browser-editable and must never be an identity.

const REAL = "11111111-1111-4111-8111-111111111111";
const CLAIMED = "22222222-2222-4222-8222-222222222222";

function signedIn({ stored = REAL }: { stored?: string } = {}) {
  getUser.mockResolvedValue({ data: { user: { id: REAL, email: "lohn@example.invalid" } }, error: null });
  getSession.mockResolvedValue({ data: { session: { user: { id: stored } } }, error: null });
  membership.mockResolvedValue({ status: "authorized", userId: REAL, fullName: "Lena Lohn", branch: "Berlin" });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("Lohn session resolution", () => {
  test("identity comes from the Auth server and the branch from lohn_users", async () => {
    signedIn();
    expect(await verifyLohnSession()).toMatchObject({ valid: true, userId: REAL, branch: "Berlin" });
    expect(await resolveLohnUser()).toEqual({ valid: true, userId: REAL });
    expect(membership).toHaveBeenCalledWith(expect.anything(), REAL);
  });

  test("a stored user naming another account is refused before any lookup, and no id is logged", async () => {
    signedIn({ stored: CLAIMED });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await verifyLohnSession()).toEqual({ valid: false });
    expect(await resolveLohnUser()).toEqual({ valid: false });
    expect(membership).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(new RegExp(`${REAL}|${CLAIMED}`));
  });

  test("no session at all is invalid", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: new AuthSessionMissingError() });
    expect(await resolveLohnUser()).toEqual({ valid: false });
    expect(membership).not.toHaveBeenCalled();
  });

  test("a session that disappears after the Auth server check is invalid", async () => {
    signedIn();
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    expect(await resolveLohnUser()).toEqual({ valid: false });
    expect(membership).not.toHaveBeenCalled();
  });

  test("a failure while reading the stored session throws instead of reading as a denial", async () => {
    signedIn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    getSession.mockResolvedValue({ data: { session: null }, error: new AuthApiError("refresh failed", 500, "unexpected_failure") });
    await expect(resolveLohnUser()).rejects.toThrow("Lohn session check failed");
    expect(membership).not.toHaveBeenCalled();
  });

  test("a rejected access token throws instead of falling back to the cookie", async () => {
    signedIn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    getUser.mockResolvedValue({ data: { user: null }, error: new AuthApiError("bad jwt", 403, "bad_jwt") });
    await expect(resolveLohnUser()).rejects.toThrow("Lohn session check failed");
    expect(membership).not.toHaveBeenCalled();
  });

  test("an account without a lohn_users row (Office, Administrator) is invalid", async () => {
    signedIn();
    membership.mockResolvedValue({ status: "unauthorized" });
    expect(await resolveLohnUser()).toEqual({ valid: false });
  });
});

// No alternate path: these read the sources, so a new Lohn entry point cannot quietly skip the check.
describe("every Lohn entry point goes through the verified session", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
    );
  const lohn = ["app/lohn", "app/api/lohn", "lib/lohn", "components/lohn"].flatMap(files);
  const read = (file: string) => readFileSync(file, "utf8");
  const GATE = /await (verifyLohnSession|resolveLohnUser)\(\)/g;

  test("getSession() is read only by the cookie comparison in lib/lohn/session.ts", () => {
    const readers = lohn.filter((file) => /\.getSession\(/.test(read(file)));
    expect(readers).toEqual(["lib/lohn/session.ts"]);
    expect(read("lib/lohn/session.ts").match(/\.getSession\(/g)).toHaveLength(1);
    expect(read("lib/lohn/session.ts")).not.toMatch(/userId: session\??\.user\./);
  });

  test("pages and route handlers gate themselves", () => {
    // The list pages delegate to a shared component that gates itself; /lohn/login is the guest page.
    const ungated = lohn
      .filter((file) => /\/(page\.tsx|route\.ts)$/.test(file))
      .filter((file) => !read(file).match(GATE) && !/<LohnReviewListPage /.test(read(file)) && !/<LohnNachreichungPage /.test(read(file)));
    expect(ungated).toEqual([]);
    expect(read("components/lohn/lohn-review-list-page.tsx").match(GATE)).toHaveLength(1);
    expect(read("components/lohn/lohn-nachreichung-page.tsx").match(GATE)).toHaveLength(1);
  });

  test("every server action gates itself, apart from signing in and out", () => {
    const actionFiles = lohn.filter((file) => /^["']use server["']/.test(read(file)));
    const gated = actionFiles.filter((file) => !["app/lohn/(dashboard)/actions.ts", "app/lohn/login/actions.ts"].includes(file));
    expect(gated.length).toBeGreaterThanOrEqual(2);
    for (const file of gated) {
      const actions = read(file).split(/^export async function /m).slice(1);
      const missing = actions.filter((body) => !body.match(GATE)).map((body) => `${file}: ${body.split("(")[0]}`);
      expect(missing).toEqual([]);
    }
  });
});
