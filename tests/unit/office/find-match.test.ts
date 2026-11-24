import { describe, expect, test } from "vitest";
import { highlightParts, nameMatches, normalizeSearch } from "@/lib/office/find-match";

describe("nameMatches (same rules as the SQL matcher)", () => {
  test("partial, full, either order, case and umlaut folding, whitespace", () => {
    expect(nameMatches("Maria", "Schmidt", "Mar")).toBe(true);
    expect(nameMatches("Maria", "Schmidt", "  maria   SCHMIDT ")).toBe(true);
    expect(nameMatches("Maria", "Schmidt", "schmidt maria")).toBe(true);
    expect(nameMatches("Jürgen", "Müller", "mueller")).toBe(true);
    expect(nameMatches("Jürgen", "Müller", "JÜRGEN müller")).toBe(true);
    expect(nameMatches("Straße", "X", "strasse")).toBe(true);
    expect(nameMatches("Anna", "Meier", " anna meier")).toBe(true);
  });
  test("no match, blank term and null names", () => {
    expect(nameMatches("Anna", "Meier", "xyz")).toBe(false);
    expect(nameMatches("Anna", "Meier", "anna zzz")).toBe(false);
    expect(nameMatches("Anna", "Meier", "   ")).toBe(false);
    expect(nameMatches(null, null, "a")).toBe(false);
  });
  test("normalize", () => {
    expect(normalizeSearch(" ÄÖÜß ")).toBe("aeoeuess");
  });
});

describe("highlightParts", () => {
  const text = (parts: { text: string; match: boolean }[]) => parts.map((p) => (p.match ? `[${p.text}]` : p.text)).join("");
  test("marks exactly the matching characters", () => {
    expect(text(highlightParts("Maria Marx", "mar"))).toBe("[Mar]ia [Mar]x");
    expect(text(highlightParts("Anna Meier", "ann mei"))).toBe("[Ann]a [Mei]er");
  });
  test("finds the umlaut spelling when the term uses ue/ae/oe/ss and vice versa", () => {
    expect(text(highlightParts("Jürgen Müller", "mueller"))).toBe("Jürgen [Müller]");
    expect(text(highlightParts("Jürgen Müller", "müller"))).toBe("Jürgen [Müller]");
    expect(text(highlightParts("Straße", "strasse"))).toBe("[Straße]");
  });
  test("no term or no hit leaves the text untouched", () => {
    expect(highlightParts("Anna", "")).toEqual([{ text: "Anna", match: false }]);
    expect(highlightParts("Anna", "zzz")).toEqual([{ text: "Anna", match: false }]);
  });
  test("regex characters in the term are literal", () => {
    expect(() => highlightParts("Anna", "a(b[")).not.toThrow();
  });
});
