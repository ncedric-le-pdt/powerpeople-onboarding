import { describe, expect, test } from "vitest";
import { BRANCH_VALUES } from "@/lib/data/branches";
import {
  adminBranchCookieOptions,
  canResolveDocumentRequirements,
  parseAdminBranchSelection,
  resolveOfficeBranchContext,
  serializeAdminBranchSelection,
} from "@/lib/office/branch-context";

const ADMIN = "11111111-1111-4111-8111-111111111111";
const OTHER_ADMIN = "22222222-2222-4222-8222-222222222222";

describe("administrator branch selection", () => {
  test.each(BRANCH_VALUES)("round-trips %s for the account that selected it", (branch) => {
    expect(parseAdminBranchSelection(serializeAdminBranchSelection(ADMIN, branch), ADMIN)).toBe(branch);
  });

  test("never carries over to another account", () => {
    expect(parseAdminBranchSelection(serializeAdminBranchSelection(ADMIN, "Berlin"), OTHER_ADMIN)).toBeNull();
  });

  test.each([
    undefined,
    "",
    "Berlin",
    `${ADMIN}`,
    `${ADMIN}:`,
    `${ADMIN}:Bremen`,
    `${ADMIN}:berlin`,
    `${ADMIN}:Berlin `,
    `${ADMIN}:Berlin:Mannheim`,
    `${ADMIN}:*`,
    `${ADMIN}:all`,
  ])("rejects %j", (value) => {
    expect(parseAdminBranchSelection(value, ADMIN)).toBeNull();
  });

  test("rejects everything when no user id is known", () => {
    expect(parseAdminBranchSelection(":Berlin", "")).toBeNull();
  });

  test("the cookie is unreadable to scripts, reaches /api and does not outlive the browser session", () => {
    expect(adminBranchCookieOptions(true)).toEqual({ httpOnly: true, sameSite: "lax", secure: true, path: "/" });
  });
});

describe("resolveOfficeBranchContext", () => {
  test("an Office user always gets the assigned branch, whatever the cookie says", () => {
    for (const other of BRANCH_VALUES) {
      expect(
        resolveOfficeBranchContext({
          userId: ADMIN,
          role: "office",
          assignedBranch: "Mannheim",
          selectionCookie: serializeAdminBranchSelection(ADMIN, other),
        }),
      ).toEqual({ status: "ok", branch: "Mannheim" });
    }
  });

  test.each([null, "", "Bremen"])("an Office account with branch %j is denied, never widened by a cookie", (assignedBranch) => {
    expect(
      resolveOfficeBranchContext({
        userId: ADMIN,
        role: "office",
        assignedBranch,
        selectionCookie: serializeAdminBranchSelection(ADMIN, "Berlin"),
      }),
    ).toEqual({ status: "invalid_account" });
  });

  test("an Administrator has no default branch", () => {
    expect(
      resolveOfficeBranchContext({ userId: ADMIN, role: "admin", assignedBranch: null, selectionCookie: undefined }),
    ).toEqual({ status: "branch_required" });
  });

  test("an Administrator's assigned branch is never used as a fallback", () => {
    expect(
      resolveOfficeBranchContext({ userId: ADMIN, role: "admin", assignedBranch: "Mannheim", selectionCookie: undefined }),
    ).toEqual({ status: "branch_required" });
  });

  test("an Administrator works in exactly the selected branch", () => {
    expect(
      resolveOfficeBranchContext({
        userId: ADMIN,
        role: "admin",
        assignedBranch: null,
        selectionCookie: serializeAdminBranchSelection(ADMIN, "Hannover"),
      }),
    ).toEqual({ status: "ok", branch: "Hannover" });
  });

  test.each(["", "lohn", "Admin", "superadmin"])("unknown role %j is denied", (role) => {
    expect(
      resolveOfficeBranchContext({
        userId: ADMIN,
        role,
        assignedBranch: "Mannheim",
        selectionCookie: serializeAdminBranchSelection(ADMIN, "Berlin"),
      }),
    ).toEqual({ status: "invalid_account" });
  });
});

describe("canResolveDocumentRequirements", () => {
  test("is limited to Administrators", () => {
    expect(canResolveDocumentRequirements("admin")).toBe(true);
    for (const role of ["office", "lohn", "", "Admin"]) expect(canResolveDocumentRequirements(role)).toBe(false);
  });
});
