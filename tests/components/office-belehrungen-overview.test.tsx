// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { BelehrungenCards } from "@/components/office/belehrungen-cards";
import {
  LOHN_BELEHRUNGEN_VIEW_LABELS,
  OFFICE_BELEHRUNGEN_VIEWS,
  parseOfficeBelehrungenView,
} from "@/lib/office/belehrungen-types";

describe("Office Belehrungen overview without Exportiert", () => {
  const counts = { exportiert: 9, geschickt: 3, noch_offen: 2, abgegeben: 5 };

  test("three evenly laid out cards: Geschickt, Offen, Abgegeben; counters unchanged; no Exportiert", () => {
    const { container } = render(
      <BelehrungenCards counts={counts} activeView="geschickt" views={OFFICE_BELEHRUNGEN_VIEWS} labels={LOHN_BELEHRUNGEN_VIEW_LABELS} />,
    );
    expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual(["3Geschickt", "2Offen", "5Abgegeben"]);
    expect(screen.queryByText("Exportiert")).toBeNull();
    expect(container.firstElementChild?.className).toMatch(/sm:grid-cols-3/);
  });

  test("a stale or missing view falls back to Geschickt; the monitoring tabs stay valid", () => {
    expect(parseOfficeBelehrungenView(undefined)).toBe("geschickt");
    expect(parseOfficeBelehrungenView("exportiert")).toBe("geschickt");
    expect(parseOfficeBelehrungenView("osh_fehler")).toBe("osh_fehler");
    expect(parseOfficeBelehrungenView("abgegeben")).toBe("abgegeben");
  });
});
