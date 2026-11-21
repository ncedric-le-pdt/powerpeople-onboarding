import { describe, expect, test } from "vitest";
import {
  buildBelehrungenHref,
  parseBelehrungenAnyView,
  parseBelehrungenPage,
  parseBelehrungenView,
} from "@/lib/office/belehrungen-types";

describe("parseBelehrungenView", () => {
  test.each(["exportiert", "geschickt", "noch_offen", "abgegeben"])("accepts %s", (view) => {
    expect(parseBelehrungenView(view)).toBe(view);
  });

  test.each([undefined, "", "unknown", "EXPORTIERT", ["geschickt", "abgegeben"], "geschickt; drop table"])(
    "falls back to exportiert for %j",
    (raw) => {
      expect(parseBelehrungenView(raw as string | string[] | undefined)).toBe("exportiert");
    },
  );
});

describe("parseBelehrungenPage", () => {
  test("accepts a positive integer", () => {
    expect(parseBelehrungenPage("3")).toBe(3);
  });

  test.each([undefined, "", "0", "-1", "1.5", "abc", "01", "9999999", ["2", "3"]])("falls back to 1 for %j", (raw) => {
    expect(parseBelehrungenPage(raw as string | string[] | undefined)).toBe(1);
  });
});

describe("monitoring views", () => {
  test("parseBelehrungenAnyView accepts the monitoring tabs, parseBelehrungenView still does not", () => {
    expect(parseBelehrungenAnyView("osh_fehler")).toBe("osh_fehler");
    expect(parseBelehrungenAnyView("einladungen")).toBe("einladungen");
    expect(parseBelehrungenAnyView("wartet_auf_mitarbeiter")).toBe("wartet_auf_mitarbeiter");
    expect(parseBelehrungenAnyView("evil")).toBe("exportiert");
    expect(parseBelehrungenAnyView(["osh_fehler"])).toBe("exportiert");
    expect(parseBelehrungenView("osh_fehler")).toBe("exportiert");
  });

  test("hrefs honour the section base path (Lohn vs Office)", () => {
    expect(buildBelehrungenHref("osh_fehler", 2, "/lohn/belehrungen")).toBe("/lohn/belehrungen?view=osh_fehler&page=2");
    expect(buildBelehrungenHref("exportiert", 1, "/lohn/belehrungen")).toBe("/lohn/belehrungen");
    expect(buildBelehrungenHref("einladungen")).toBe("/office/belehrungen?view=einladungen");
  });
});

describe("buildBelehrungenHref", () => {
  test("omits default view and page", () => {
    expect(buildBelehrungenHref("exportiert")).toBe("/office/belehrungen");
  });

  test("keeps view and page together", () => {
    expect(buildBelehrungenHref("noch_offen", 2)).toBe("/office/belehrungen?view=noch_offen&page=2");
    expect(buildBelehrungenHref("exportiert", 3)).toBe("/office/belehrungen?page=3");
  });
});
