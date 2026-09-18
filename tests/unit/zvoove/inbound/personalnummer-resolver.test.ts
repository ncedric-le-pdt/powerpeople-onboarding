import { describe, expect, test, vi } from "vitest";
import { resolvePersonalnummer } from "@/lib/zvoove/inbound/personalnummer-resolver";
import type { ZvooveCandidate } from "@/lib/zvoove/schemas/candidate";

vi.mock("server-only", () => ({}));

const CANDIDATE: ZvooveCandidate = {
  id: 100007136,
  officeId: 100,
  firstName: "Jasin",
  lastName: "Testperson",
  email: null,
};

describe("resolvePersonalnummer", () => {
  test("fails closed today — no legitimate resolution mechanism has been confirmed (T3)", async () => {
    const result = await resolvePersonalnummer(CANDIDATE);
    expect(result).toEqual({ resolved: false });
  });

  test("never derives a value from candidate.id even while unresolved", async () => {
    const result = await resolvePersonalnummer(CANDIDATE);
    expect(result.resolved).toBe(false);
    expect(result).not.toHaveProperty("personalnummer");
  });

  test("behaves identically regardless of the candidate's resource id shape — still fails closed", async () => {
    const other: ZvooveCandidate = { ...CANDIDATE, id: 55555 };
    const result = await resolvePersonalnummer(other);
    expect(result).toEqual({ resolved: false });
  });
});
