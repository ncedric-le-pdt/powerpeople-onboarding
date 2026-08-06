import { describe, expect, test } from "vitest";
import { deriveEuCitizenshipFromNationality } from "@/lib/data/eu-countries";

// Infrastructure smoke test (Ticket 5.12.1) — proves Vitest, the Node
// environment, and the `@/*` path alias all work end-to-end against a
// real, unmodified production helper. Full business-rule coverage of
// this module (every EU member, non-member, legacy/unrecognized value)
// belongs to Ticket 5.12.2.
describe("deriveEuCitizenshipFromNationality", () => {
  test("returns true for an EU nationality", () => {
    expect(deriveEuCitizenshipFromNationality("Deutschland")).toBe(true);
  });

  test("returns false for a non-EU nationality", () => {
    expect(deriveEuCitizenshipFromNationality("Kamerun")).toBe(false);
  });

  test("returns null for an unrecognized value", () => {
    expect(deriveEuCitizenshipFromNationality("not-a-real-country")).toBeNull();
  });
});
