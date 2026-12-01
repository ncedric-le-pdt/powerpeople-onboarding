import { describe, expect, test } from "vitest";
import { BRANCH_VALUES, isBranch } from "@/lib/data/branches";
import { BRANCH_OPTIONS } from "@/lib/onboarding/personal-data-options";

describe("PowerPeople branches", () => {
  test("the active branch set is exactly Mannheim, Hannover, Stuttgart, Frankfurt, Berlin, Hamburg, in that order", () => {
    expect([...BRANCH_VALUES]).toEqual(["Mannheim", "Hannover", "Stuttgart", "Frankfurt", "Berlin", "Hamburg"]);
  });

  test("Berlin is a branch and Bremen is not", () => {
    expect(BRANCH_VALUES).toContain("Berlin");
    expect(BRANCH_VALUES).not.toContain("Bremen");
    expect(isBranch("Berlin")).toBe(true);
    expect(isBranch("Bremen")).toBe(false);
  });

  test("Hamburg is a branch, spelled exactly", () => {
    expect(isBranch("Hamburg")).toBe(true);
    expect(isBranch("hamburg")).toBe(false);
    expect(isBranch("Hamburg ")).toBe(false);
  });

  test("the Personal Data branch selection offers Berlin and does not offer Bremen", () => {
    expect(BRANCH_OPTIONS.map((o) => o.label)).toEqual(["Mannheim", "Hannover", "Stuttgart", "Frankfurt", "Berlin", "Hamburg"]);
    expect(BRANCH_OPTIONS.map((o) => o.value)).not.toContain("Bremen");
  });
});
