import { beforeEach, describe, expect, test, vi } from "vitest";
import { resolveVerifiedEmployee } from "@/lib/zvoove/outbound/verified-employee-resolver";

vi.mock("server-only", () => ({}));

const getLink = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-export-rpc", () => ({ getApplicantZvooveIdentityLink: (...a: unknown[]) => getLink(...a) }));
const core = vi.fn();
vi.mock("@/lib/zvoove/outbound/personalnummer-identity-resolver", () => ({ resolvePersonalnummerIdentityCore: (...a: unknown[]) => core(...a) }));
const logFailure = vi.fn();
vi.mock("@/lib/zvoove/outbound/identity-read-diagnostic", () => ({ logIdentityReadFailure: (...a: unknown[]) => logFailure(...a) }));

const LINK = { personalnummer: "55", personalnummerSource: "candidate_id", resourceType: "candidate", resourceId: "55" };

beforeEach(() => {
  [getLink, core, logFailure].forEach((m) => m.mockReset());
  getLink.mockResolvedValue(LINK);
});

describe("link", () => {
  test("no link or an unreadable link -> unavailable, nothing is read from zvoove", async () => {
    getLink.mockResolvedValueOnce(null);
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "unavailable" });
    getLink.mockResolvedValueOnce("error");
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "unavailable" });
    expect(core).not.toHaveBeenCalled();
  });

  test("a link without a resolved zvoove id waits", async () => {
    getLink.mockResolvedValue({ ...LINK, resourceId: null });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "deferred" });
    expect(core).not.toHaveBeenCalled();
  });
});

describe("verification", () => {
  test("passes the stored Personalnummer, its provenance and the cached type/id to the verifier", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "55", changed: false });
    await resolveVerifiedEmployee("a");
    expect(core).toHaveBeenCalledWith("55", "candidate", "55", "candidate_id");
  });

  test("a verified candidate waits", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "55", changed: false });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "deferred" });
  });

  test("a verified employee is the target", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "55", changed: false });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "employee", id: "55" });
  });

  test("candidate converted to employee: the same-id fallback result is accepted only because it was verified", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "55", changed: true });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "employee", id: "55" });
  });

  test("a cached 'employee' link is verified too (never trusted blindly)", async () => {
    getLink.mockResolvedValue({ ...LINK, resourceType: "employee", personalnummerSource: "external_payroll_employee_number" });
    core.mockResolvedValue({ resolved: false, errorCode: "personalnummer_mismatch" });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "blocked", reason: "identity_mismatch" });
    expect(core).toHaveBeenCalledWith("55", "employee", "55", "external_payroll_employee_number");
  });

  test.each([
    ["personalnummer_mismatch", "identity_mismatch"],
    ["personalnummer_mismatch_after_fallback", "identity_mismatch"],
    ["personalnummer_unverified", "identity_unverified"],
    ["personalnummer_name_match_unconfirmed", "identity_name_match_unconfirmed"],
    ["zvoove_identity_reconciliation_required", "identity_unresolvable"],
  ])("%s blocks as %s (ambiguous or wrong identity never writes)", async (errorCode, reason) => {
    core.mockResolvedValue({ resolved: false, errorCode });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "blocked", reason });
  });

  test.each(["zvoove_read_failed", "zvoove_response_incompatible"])("%s is transient: unavailable, logged, nothing decided", async (errorCode) => {
    core.mockResolvedValue({ resolved: false, errorCode });
    expect(await resolveVerifiedEmployee("a")).toEqual({ kind: "unavailable" });
    expect(logFailure).toHaveBeenCalledTimes(1);
  });
});
