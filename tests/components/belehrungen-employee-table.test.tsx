// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
};

describe("BelehrungenEmployeeTable", () => {
  test("shows name (linked to the Belehrungen detail page), Personalnummer and the export date", () => {
    render(<BelehrungenEmployeeTable view="exportiert" items={[ITEM]} />);

    expect(screen.getByRole("columnheader", { name: "Exportiert am" })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Erika Muster" });
    expect(link).toHaveAttribute("href", `/office/belehrungen/${ITEM.applicantId}`);
    expect(screen.getByText("100234")).toBeInTheDocument();
    expect(screen.getByText("01.10.2026, 12:30")).toBeInTheDocument();
  });

  test("never shows email or phone in the list", () => {
    render(<BelehrungenEmployeeTable view="exportiert" items={[ITEM]} />);

    expect(screen.queryByRole("columnheader", { name: /mail/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /Telefon/i })).not.toBeInTheDocument();
  });

  test("the Abgegeben view shows the submission date; an unknown date falls back to a dash", () => {
    render(<BelehrungenEmployeeTable view="abgegeben" items={[ITEM, { ...ITEM, applicantId: "2", submittedAt: null }]} />);

    expect(screen.getByRole("columnheader", { name: "Abgegeben am" })).toBeInTheDocument();
    expect(screen.getByText("05.10.2026, 10:00")).toBeInTheDocument();
    expect(screen.getByText("–")).toBeInTheDocument();
  });

  test("Exportiert rows are selectable one by one and via select-all; nothing is sent and no send button exists yet", async () => {
    const user = userEvent.setup();
    const second = { ...ITEM, applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Max", lastName: "Mustermann" };
    render(<BelehrungenEmployeeTable view="exportiert" items={[ITEM, second]} />);

    expect(screen.getByTestId("selection-summary")).toHaveTextContent("Kein Mitarbeiter ausgewählt");

    await user.click(screen.getByRole("checkbox", { name: "Erika Muster auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("1 ausgewählt");

    await user.click(screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("2 ausgewählt");

    await user.click(screen.getByRole("checkbox", { name: "Alle Mitarbeiter dieser Seite auswählen" }));
    expect(screen.getByTestId("selection-summary")).toHaveTextContent("Kein Mitarbeiter ausgewählt");

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  test("the Geschickt / Noch offen / Abgegeben views are not selectable", () => {
    render(<BelehrungenEmployeeTable view="geschickt" items={[ITEM]} />);

    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });
});
