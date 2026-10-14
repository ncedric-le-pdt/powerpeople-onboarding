// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { BelehrungenCards } from "@/components/office/belehrungen-cards";

const COUNTS = { exportiert: 12, geschickt: 3, noch_offen: 0, abgegeben: 7 };

describe("BelehrungenCards", () => {
  test("renders exactly four cards in order Exportiert, Geschickt, Noch offen, Abgegeben", () => {
    render(<BelehrungenCards counts={COUNTS} activeView="exportiert" />);

    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(links.map((link) => link.textContent)).toEqual([
      "12Exportiert",
      "3Geschickt",
      "0Noch offen",
      "7Abgegeben",
    ]);
  });

  test("each card links to its own view (Exportiert is the plain route)", () => {
    render(<BelehrungenCards counts={COUNTS} activeView="exportiert" />);

    expect(screen.getByRole("link", { name: /Exportiert/ })).toHaveAttribute("href", "/office/belehrungen");
    expect(screen.getByRole("link", { name: /Geschickt/ })).toHaveAttribute("href", "/office/belehrungen?view=geschickt");
    expect(screen.getByRole("link", { name: /Noch offen/ })).toHaveAttribute("href", "/office/belehrungen?view=noch_offen");
    expect(screen.getByRole("link", { name: /Abgegeben/ })).toHaveAttribute("href", "/office/belehrungen?view=abgegeben");
  });

  test("shows the passed counts, including a valid zero — nothing is hardcoded", () => {
    render(<BelehrungenCards counts={{ exportiert: 41, geschickt: 0, noch_offen: 0, abgegeben: 0 }} activeView="geschickt" />);

    expect(screen.getByRole("link", { name: /Exportiert/ })).toHaveTextContent("41");
    expect(screen.getByRole("link", { name: /Geschickt/ })).toHaveTextContent("0");
  });

  test("only the selected card carries aria-current", () => {
    render(<BelehrungenCards counts={COUNTS} activeView="noch_offen" />);

    expect(screen.getByRole("link", { name: /Noch offen/ })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: /Exportiert/ })).not.toHaveAttribute("aria-current");
  });
});
