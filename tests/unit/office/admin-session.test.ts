import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
// React's cache() memoizes per request; each call here is its own request.
vi.mock("react", () => ({ cache: <T,>(fn: T) => fn }));

const { getUser, getSession, signIn, signOut, row, cookieJar } = vi.hoisted(() => ({
  getUser: vi.fn(),
  getSession: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  row: { current: null as null | Record<string, unknown> },
  cookieJar: new Map<string, string>(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieJar.set(name, value),
    delete: (name: string) => void cookieJar.delete(name),
  }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser, getSession, signInWithPassword: signIn, signOut },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row.current, error: null }) }) }) }),
  }),
}));

import { checkOfficeAuthorization } from "@/lib/office/authorization";
import { signInOfficeUser, signOutOfficeUser } from "@/lib/office/auth";
import { resolveOfficeBranch, verifyOfficeSession } from "@/lib/office/session";
import { selectOfficeBranchAction } from "@/app/office/select-branch/actions";
import { ADMIN_BRANCH_COOKIE_NAME } from "@/lib/office/branch-context";

const ADMIN = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const adminRow = { id: ADMIN, full_name: "Admin", role: "admin", branch: null };
const officeRow = { id: ADMIN, full_name: "Office", role: "office", branch: "Mannheim" };

beforeEach(() => {
  vi.clearAllMocks();
  cookieJar.clear();
  row.current = adminRow;
  const user = { id: ADMIN, email: "a@example.invalid" };
  getUser.mockResolvedValue({ data: { user }, error: null });
  getSession.mockResolvedValue({ data: { session: { user } }, error: null });
  signIn.mockResolvedValue({ data: { user }, error: null });
  signOut.mockResolvedValue({ error: null });
});

describe("Administrator session", () => {
  test("has no branch until one is selected: both gates refuse", async () => {
    expect(await verifyOfficeSession()).toEqual({ valid: false, reason: "branch_required" });
    expect(await resolveOfficeBranch()).toEqual({ valid: false });
  });

  test("works in the selected branch after selecting it", async () => {
    expect(await selectOfficeBranchAction("Berlin")).toEqual({ success: true });
    expect(await verifyOfficeSession()).toMatchObject({ valid: true, role: "admin", branch: "Berlin" });
    expect(await resolveOfficeBranch()).toMatchObject({ valid: true, role: "admin", branch: "Berlin" });
  });

  test("an invalid branch is refused and stores nothing", async () => {
    expect((await selectOfficeBranchAction("Bremen")).success).toBe(false);
    expect(cookieJar.size).toBe(0);
  });

  test("a selection made by another account is ignored", async () => {
    cookieJar.set(ADMIN_BRANCH_COOKIE_NAME, `${OTHER}:Berlin`);
    expect(await verifyOfficeSession()).toEqual({ valid: false, reason: "branch_required" });
  });

  test("sign-out clears the selection, even when the sign-out itself fails", async () => {
    await selectOfficeBranchAction("Berlin");
    signOut.mockResolvedValue({ error: { code: "unexpected_failure" } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await signOutOfficeUser()).toEqual({ status: "error" });
    expect(cookieJar.has(ADMIN_BRANCH_COOKIE_NAME)).toBe(false);
  });

  test("sign-in clears a selection left behind", async () => {
    cookieJar.set(ADMIN_BRANCH_COOKIE_NAME, `${ADMIN}:Berlin`);
    expect(await signInOfficeUser("a@example.invalid", "x")).toMatchObject({
      status: "success",
      role: "admin",
      branch: null,
    });
    expect(cookieJar.has(ADMIN_BRANCH_COOKIE_NAME)).toBe(false);
  });

  test("a deactivated account (hidden row) is refused although its token and selection are still there", async () => {
    await selectOfficeBranchAction("Berlin");
    row.current = null;
    expect(await verifyOfficeSession()).toEqual({ valid: false });
    expect(await resolveOfficeBranch()).toEqual({ valid: false });
    expect((await selectOfficeBranchAction("Mannheim")).success).toBe(false);
    expect(await signInOfficeUser("a@example.invalid", "x")).toEqual({ status: "unauthorized" });
  });

  test("a role change applies on the next request, whatever the token says", async () => {
    await selectOfficeBranchAction("Berlin");
    row.current = officeRow;
    expect(await verifyOfficeSession()).toMatchObject({ valid: true, role: "office", branch: "Mannheim" });
  });
});

describe("Office user", () => {
  test("cannot select a branch, and a forged selection cookie changes nothing", async () => {
    row.current = officeRow;
    expect((await selectOfficeBranchAction("Berlin")).success).toBe(false);
    cookieJar.set(ADMIN_BRANCH_COOKIE_NAME, `${ADMIN}:Berlin`);
    expect(await verifyOfficeSession()).toMatchObject({ valid: true, role: "office", branch: "Mannheim" });
    expect(await resolveOfficeBranch()).toMatchObject({ valid: true, branch: "Mannheim" });
  });

  test("a schema without the role column denies by throwing, never by granting", async () => {
    // The new application against the old schema (rollout state C).
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = {
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: "42703" } }) }) }),
      }),
    };
    await expect(checkOfficeAuthorization(client as never, ADMIN)).rejects.toThrow("office_users lookup failed");
  });
});
