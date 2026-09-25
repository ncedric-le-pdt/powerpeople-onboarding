import { describe, expect, test, vi } from "vitest";
import { resolvePersonalnummer, resolvePersonalnummerFromCandidateId } from "@/lib/zvoove/inbound/personalnummer-resolver";
import type { ZvooveCandidate } from "@/lib/zvoove/schemas/candidate";

vi.mock("server-only", () => ({}));

const CANDIDATE: ZvooveCandidate = {
  id: 100007136,
  officeId: 100,
  firstName: "Jasin",
  lastName: "Testperson",
  email: null,
  externalPayrollEmployeeNumber: 100007136,
};

describe("resolvePersonalnummer", () => {
  test("resolves to the normalized (string) form of a valid externalPayrollEmployeeNumber", async () => {
    const result = await resolvePersonalnummer(CANDIDATE);
    expect(result).toEqual({ resolved: true, personalnummer: "100007136" });
  });

  test("resolves from externalPayrollEmployeeNumber even when it differs from candidate.id — the four live-observed equalities must never become an implementation invariant", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE, id: 55555, externalPayrollEmployeeNumber: 999999 };
    const result = await resolvePersonalnummer(candidate);
    expect(result).toEqual({ resolved: true, personalnummer: "999999" });
  });

  test("fails closed when externalPayrollEmployeeNumber is null", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE, externalPayrollEmployeeNumber: null };
    const result = await resolvePersonalnummer(candidate);
    expect(result).toEqual({ resolved: false });
  });

  test("fails closed when externalPayrollEmployeeNumber is absent (undefined)", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE };
    delete (candidate as Partial<ZvooveCandidate>).externalPayrollEmployeeNumber;
    const result = await resolvePersonalnummer(candidate);
    expect(result).toEqual({ resolved: false });
  });

  test("never derives a value from candidate.id while unresolved", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE, id: 999999, externalPayrollEmployeeNumber: null };
    const result = await resolvePersonalnummer(candidate);
    expect(result.resolved).toBe(false);
    expect(result).not.toHaveProperty("personalnummer");
  });

  test("never derives a value from candidate.id while resolved, even if id and externalPayrollEmployeeNumber happen to be equal", async () => {
    // Equality here is coincidental (matches the live-observed shape),
    // not something the resolver is allowed to rely on — proven by the
    // "differs from candidate.id" test above resolving correctly from
    // the same code path.
    const result = await resolvePersonalnummer(CANDIDATE);
    expect(result).toEqual({ resolved: true, personalnummer: String(CANDIDATE.id) });
  });
});

describe("resolvePersonalnummerFromCandidateId (Ticket 1 — Cockpit -> Transfer -> Applicant workflow)", () => {
  test("resolves to the normalized (string) form of candidate.id", async () => {
    const result = await resolvePersonalnummerFromCandidateId(CANDIDATE);
    expect(result).toEqual({ resolved: true, personalnummer: String(CANDIDATE.id) });
  });

  test("resolves from candidate.id even when externalPayrollEmployeeNumber is null — the two candidates observed live (100007158/100007159) had this exact shape", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE, id: 100007159, externalPayrollEmployeeNumber: null };
    const result = await resolvePersonalnummerFromCandidateId(candidate);
    expect(result).toEqual({ resolved: true, personalnummer: "100007159" });
  });

  test("resolves from candidate.id even when externalPayrollEmployeeNumber is a different, unrelated value", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE, id: 100007158, externalPayrollEmployeeNumber: 999999 };
    const result = await resolvePersonalnummerFromCandidateId(candidate);
    expect(result).toEqual({ resolved: true, personalnummer: "100007158" });
  });

  test("never reads externalPayrollEmployeeNumber at all — resolves even when the field is absent (undefined)", async () => {
    const candidate: ZvooveCandidate = { ...CANDIDATE, id: 100007158 };
    delete (candidate as Partial<ZvooveCandidate>).externalPayrollEmployeeNumber;
    const result = await resolvePersonalnummerFromCandidateId(candidate);
    expect(result).toEqual({ resolved: true, personalnummer: "100007158" });
  });
});
