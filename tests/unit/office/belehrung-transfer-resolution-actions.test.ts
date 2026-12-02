import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { verifyOffice, resolveService } = vi.hoisted(() => ({ verifyOffice: vi.fn(), resolveService: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verifyOffice }));
vi.mock("@/lib/office/belehrung-transfer-resolution-service", () => ({ resolveBelehrungTransferError: resolveService }));
vi.mock("@/lib/zvoove/outbound/completion-export-rpc", () => ({ retryOfficeCompletionExportRow: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/completion-export-service", () => ({ runCompletionExportJob: vi.fn() }));
vi.mock("@/lib/belehrungen/completion/service", () => ({ retryOfficeCompletionGeneration: vi.fn() }));
vi.mock("@/lib/office/belehrung-invitation-service", () => ({
  attemptBelehrungInvitation: vi.fn(),
  attemptBulkBelehrungInvitations: vi.fn(),
  correctBelehrungInvitationEmail: vi.fn(),
  getBelehrungInvitationTargets: vi.fn(),
  resolveBelehrungUnknownSend: vi.fn(),
}));
vi.mock("@/lib/belehrungen/config", () => ({ resolveBelehrungenSendMode: () => "preview" }));

import { resolveBelehrungTransferErrorAction } from "@/app/office/(dashboard)/belehrungen/actions";
import { canResolveTransferErrors } from "@/lib/office/branch-context";

const ID = "3f2c1d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const admin = { valid: true, role: "admin", userId: "admin-1", branch: "Hannover" };

beforeEach(() => {
  verifyOffice.mockReset();
  resolveService.mockReset();
  verifyOffice.mockResolvedValue(admin);
  resolveService.mockResolvedValue("resolved");
});

describe("canResolveTransferErrors", () => {
  test("only Administrators", () => {
    expect(canResolveTransferErrors("admin")).toBe(true);
    expect(canResolveTransferErrors("office")).toBe(false);
    expect(canResolveTransferErrors("lohn")).toBe(false);
    expect(canResolveTransferErrors("")).toBe(false);
  });
});

describe("resolveBelehrungTransferErrorAction", () => {
  test("role, user and branch come from the verified session, never from the input", async () => {
    const result = await resolveBelehrungTransferErrorAction({ kind: "osh", exportId: ID, reason: "  in zvoove geprüft  ", ...{ branch: "Berlin", userId: "evil" } });
    expect(result.success).toBe(true);
    expect(resolveService).toHaveBeenCalledWith({ kind: "osh", exportId: ID, reason: "in zvoove geprüft", userId: "admin-1", branch: "Hannover" });
  });

  test("an invalid session, an ordinary Office role and Lohn never reach the database", async () => {
    verifyOffice.mockResolvedValue({ valid: false });
    expect((await resolveBelehrungTransferErrorAction({ kind: "osh", exportId: ID, reason: "x" })).success).toBe(false);
    verifyOffice.mockResolvedValue({ ...admin, role: "office" });
    const denied = await resolveBelehrungTransferErrorAction({ kind: "osh", exportId: ID, reason: "x" });
    expect(denied).toEqual({ success: false, error: "Diese Aktion ist Administratoren vorbehalten." });
    expect(resolveService).not.toHaveBeenCalled();
  });

  test.each([
    ["an empty reason", { kind: "osh", exportId: ID, reason: "" }],
    ["a blank reason", { kind: "osh", exportId: ID, reason: "  \n  " }],
    ["a reason over 500 characters", { kind: "osh", exportId: ID, reason: "x".repeat(501) }],
    ["an unknown kind", { kind: "applicant", exportId: ID, reason: "x" }],
    ["a malformed id", { kind: "osh", exportId: "nope", reason: "x" }],
  ])("rejects %s before the database", async (_label, input) => {
    expect((await resolveBelehrungTransferErrorAction(input)).success).toBe(false);
    expect(resolveService).not.toHaveBeenCalled();
  });

  test.each([
    ["not_resolvable", /nicht mehr als erledigt/],
    ["not_found", /nicht gefunden/],
    ["forbidden", /Administratoren vorbehalten/],
    ["error", /nicht ausgeführt/],
  ])("maps the %s outcome to a German message", async (outcome, message) => {
    resolveService.mockResolvedValue(outcome);
    const result = await resolveBelehrungTransferErrorAction({ kind: "completion", exportId: ID, reason: "x" });
    expect(result.success).toBe(false);
    expect(result.success === false && result.error).toMatch(message);
  });
});
