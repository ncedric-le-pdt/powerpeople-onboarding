// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/belehrungen/actions", () => ({
  getInvitationTargetsAction: vi.fn(),
  sendInvitationsAction: vi.fn(),
  correctInvitationEmailAction: vi.fn(),
}));

import { BelehrungenEmployeeTable } from "@/components/office/belehrungen-employee-table";
import type { OfficeBelehrungListItem } from "@/lib/office/belehrungen-types";

const ITEM: OfficeBelehrungListItem = {
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Erika",
  lastName: "Muster",
  personalnummer: "100234",
  exportedAt: "2026-10-01T10:30:00Z",
  cycleStatus: null,
  invitedAt: null,
  folgebelehrungCompletedAt: null,
  sicherheitsbelehrungCompletedAt: null,
  submittedAt: "2026-10-05T08:00:00Z",
  nextRenewalDueOn: null,
  isHistorical: false,
};

describe("BelehrungenEmployeeTable", () => {
  test("shows name (linked to the Belehrungen detail page), Personalnummer and the export date", () => {
    render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM]} />);

    expect(screen.getByRole("columnheader", { name: "Exportiert am" })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Erika Muster" });
    expect(link).toHaveAttribute("href", `/office/belehrungen/${ITEM.applicantId}`);
    expect(screen.getByText("100234")).toBeInTheDocument();
    expect(screen.getByText("01.10.2026, 12:30")).toBeInTheDocument();
  });

  test("never shows email or phone in the list", () => {
    render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM]} />);

    expect(screen.queryByRole("columnheader", { name: /mail/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /Telefon/i })).not.toBeInTheDocument();
  });

  test("the Abgegeben view shows the submission date; an unknown date falls back to a dash", () => {
    render(<BelehrungenEmployeeTable sendMode="preview" view="abgegeben" items={[ITEM, { ...ITEM, applicantId: "2", submittedAt: null }]} />);

    expect(screen.getByRole("columnheader", { name: "Abgegeben am" })).toBeInTheDocument();
    expect(screen.getByText("05.10.2026, 10:00")).toBeInTheDocument();
    expect(screen.getByText("–")).toBeInTheDocument();
  });

  test("Exportiert rows are selectable one by one and via select-all; the send button follows the selection", async () => {
    const user = userEvent.setup();
    const second = { ...ITEM, applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Max", lastName: "Mustermann" };
    render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM, second]} />);

    expect(screen.getByTestId("selection-summary")).toHaveTextContent("Kein Mitarbeiter ausgewählt");

    await user.click(screen.getByRole("checkbox", { name: "Erika Muster auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("1 ausgewählt");

    await user.click(screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("2 ausgewählt");

    await user.click(screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("Kein Mitarbeiter ausgewählt");
    expect(screen.getByRole("button", { name: "Belehrung senden" })).toBeDisabled();
  });

  test("sending is disabled in off mode even with a selection, and the mode notice is shown", async () => {
    const user = userEvent.setup();
    render(<BelehrungenEmployeeTable sendMode="off" view="exportiert" items={[ITEM]} />);
    await user.click(screen.getByRole("checkbox", { name: "Erika Muster auswählen" }));
    expect(screen.getByRole("button", { name: "Belehrung senden" })).toBeDisabled();
    expect(screen.getByTestId("send-mode-notice")).toHaveTextContent("deaktiviert");
  });

  test("the other views have no send button", () => {
    render(<BelehrungenEmployeeTable sendMode="preview" view="geschickt" items={[ITEM]} />);
    expect(screen.queryByRole("button", { name: "Belehrung senden" })).not.toBeInTheDocument();
  });

  test("the Geschickt / Noch offen / Abgegeben views are not selectable", () => {
    render(<BelehrungenEmployeeTable sendMode="preview" view="geschickt" items={[ITEM]} />);

    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  describe("full-row navigation", () => {
    const SECOND = { ...ITEM, applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Max", lastName: "Mustermann" };

    test("each row is a relative, pointer, hover-highlighted row whose single link stretches over the whole row", () => {
      render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM, SECOND]} />);

      const row = screen.getByRole("link", { name: "Erika Muster" }).closest("tr")!;
      expect(row.className).toMatch(/\brelative\b/);
      expect(row.className).toContain("cursor-pointer");
      expect(row.className).toContain("hover:bg-brand-bg-secondary/60");

      const links = within(row).getAllByRole("link");
      expect(links).toHaveLength(1);
      expect(links[0].className).toContain("after:absolute");
      expect(links[0].className).toContain("after:inset-0");
      expect(links[0]).toHaveAttribute("href", `/office/belehrungen/${ITEM.applicantId}`);
    });

    test("no nested interactive controls: the link wraps only text and rows keep table semantics", () => {
      render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM]} />);

      const link = screen.getByRole("link", { name: "Erika Muster" });
      expect(link.querySelector("input, button, a")).toBeNull();
      expect(screen.getByRole("table")).toBeInTheDocument();
      expect(screen.getAllByRole("row")).toHaveLength(2); // header + 1 employee
      expect(screen.getAllByRole("cell").length).toBeGreaterThanOrEqual(4);
    });

    test("the row checkbox sits above the stretched link and outside it, so clicking it selects without following the link", async () => {
      const user = userEvent.setup();
      render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM]} />);

      const checkbox = screen.getByRole("checkbox", { name: "Erika Muster auswählen" });
      const link = screen.getByRole("link", { name: "Erika Muster" });
      expect(checkbox.closest("td")!.className).toMatch(/\bz-10\b/);
      expect(checkbox.closest("td")!.className).toMatch(/\brelative\b/);
      expect(link.contains(checkbox)).toBe(false);

      const clicks: Event[] = [];
      link.addEventListener("click", (event) => clicks.push(event));
      await user.click(checkbox);

      expect(checkbox).toBeChecked();
      expect(clicks).toHaveLength(0);
      expect(screen.getByTestId("selection-summary")).toHaveTextContent("1 ausgewählt");
    });

    test("the select-all checkbox lives in the header, outside every row link, and does not navigate", async () => {
      const user = userEvent.setup();
      render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM, SECOND]} />);

      const selectAll = screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" });
      expect(selectAll.closest("thead")).not.toBeNull();
      expect(selectAll.closest("a")).toBeNull();

      const clicks: Event[] = [];
      for (const link of screen.getAllByRole("link")) link.addEventListener("click", (event) => clicks.push(event));
      await user.click(selectAll);

      expect(clicks).toHaveLength(0);
      expect(screen.getByTestId("selection-summary")).toHaveTextContent("2 ausgewählt");
    });

    test("keyboard: Tab reaches the row checkbox and then the row link; Space toggles selection, the link keeps its focus ring", async () => {
      const user = userEvent.setup();
      render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[ITEM]} />);

      await user.tab(); // select-all
      expect(screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" })).toHaveFocus();
      await user.tab();
      const rowCheckbox = screen.getByRole("checkbox", { name: "Erika Muster auswählen" });
      expect(rowCheckbox).toHaveFocus();
      await user.keyboard(" ");
      expect(rowCheckbox).toBeChecked();

      await user.tab();
      const link = screen.getByRole("link", { name: "Erika Muster" });
      expect(link).toHaveFocus();
      expect(link.className).toContain("focus-visible:ring-2");
      expect(link).toHaveAttribute("href", `/office/belehrungen/${ITEM.applicantId}`);
    });

    test("non-selectable views keep the whole-row link too", () => {
      render(<BelehrungenEmployeeTable sendMode="preview" view="abgegeben" items={[ITEM]} />);

      const link = screen.getByRole("link", { name: "Erika Muster" });
      expect(link.className).toContain("after:inset-0");
      expect(link.closest("tr")!.className).toContain("cursor-pointer");
    });
  });
});

describe("BelehrungenEmployeeTable (historical paper employees)", () => {
  const HIST = { ...ITEM, applicantId: "33333333-3333-3333-3333-333333333333", firstName: "Hanna", lastName: "Historisch", isHistorical: true };
  const NEW_A = { ...ITEM, applicantId: "44444444-4444-4444-4444-444444444444", firstName: "Neu", lastName: "Eins" };
  const NEW_B = { ...ITEM, applicantId: "55555555-5555-5555-5555-555555555555", firstName: "Neu", lastName: "Zwei" };

  test("a historical employee carries the visible marker, a new one does not", () => {
    render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[HIST, NEW_A]} />);
    const histRow = screen.getByRole("link", { name: "Hanna Historisch" }).closest("tr")!;
    expect(within(histRow).getByTestId("historical-marker")).toHaveTextContent("Historisch (Papier)");
    const newRow = screen.getByRole("link", { name: "Neu Eins" }).closest("tr")!;
    expect(within(newRow).queryByTestId("historical-marker")).not.toBeInTheDocument();
  });

  test("select-all never selects historical employees", async () => {
    const user = userEvent.setup();
    render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[HIST, NEW_A, NEW_B]} />);
    await user.click(screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("2 ausgewählt");
    expect(screen.getByRole("checkbox", { name: "Hanna Historisch auswählen" })).not.toBeChecked();
  });

  test("a historical employee can be selected alone for an individual invitation, never mixed into a bulk", async () => {
    const user = userEvent.setup();
    render(<BelehrungenEmployeeTable sendMode="preview" view="exportiert" items={[HIST, NEW_A, NEW_B]} />);

    await user.click(screen.getByRole("checkbox", { name: "Neu Eins auswählen" }));
    await user.click(screen.getByRole("checkbox", { name: "Hanna Historisch auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("1 ausgewählt");
    expect(screen.getByRole("checkbox", { name: "Hanna Historisch auswählen" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Neu Eins auswählen" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Belehrung senden" })).toBeEnabled();

    await user.click(screen.getByRole("checkbox", { name: "Neu Zwei auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("1 ausgewählt");
    expect(screen.getByRole("checkbox", { name: "Hanna Historisch auswählen" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Neu Zwei auswählen" })).toBeChecked();
  });
});
