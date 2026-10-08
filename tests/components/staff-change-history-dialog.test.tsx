// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChangeHistoryDialog } from "@/components/staff-edit/change-history-dialog";
import { StaffEditStateNotice } from "@/components/staff-edit/edit-state-notice";
import type { StaffHistoryEvent } from "@/lib/staff-edit/history";

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const EVENTS: StaffHistoryEvent[] = [
  {
    id: "e2",
    createdAt: "2026-10-08T07:15:00+00:00",
    actorName: "Maria Beispiel",
    actorRole: "lohn",
    actorRoleLabel: "Lohn",
    fields: [
      { label: "IBAN", previous: "•••• 2051", next: "•••• 9013", changedOnly: false },
      { label: "Sozialversicherungsnummer", previous: null, next: null, changedOnly: true },
    ],
  },
  {
    id: "e1",
    createdAt: "2026-10-07T12:30:00+00:00",
    actorName: "Max Mustermann",
    actorRole: "office",
    actorRoleLabel: "Office",
    fields: [
      { label: "Straße", previous: "Alte Straße 10", next: "Neue Straße 20", changedOnly: false },
      { label: "Postleitzahl", previous: "67547", next: "67549", changedOnly: false },
    ],
  },
];

describe("ChangeHistoryDialog", () => {
  test("loads on demand and renders one card per saved section, newest first, Office and Lohn together", async () => {
    const user = userEvent.setup();
    const loadHistory = vi.fn().mockResolvedValue({ success: true, events: EVENTS });
    render(<ChangeHistoryDialog applicantId={APPLICANT_ID} loadHistory={loadHistory} />);
    expect(loadHistory).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Änderungsverlauf" }));

    expect(loadHistory).toHaveBeenCalledWith(APPLICANT_ID);
    const list = await screen.findByRole("list", { name: "Änderungen" });
    const cards = within(list).getAllByRole("listitem");
    expect(cards).toHaveLength(2);

    expect(within(cards[0]).getByText("Maria Beispiel · Lohn")).toBeInTheDocument();
    expect(within(cards[0]).getByText(/•••• 2051/)).toBeInTheDocument();
    expect(within(cards[0]).getByText(/•••• 9013/)).toBeInTheDocument();
    expect(within(cards[0]).getByText("Sozialversicherungsnummer geändert")).toBeInTheDocument();

    expect(within(cards[1]).getByText("Max Mustermann · Office")).toBeInTheDocument();
    expect(within(cards[1]).getByText(/Alte Straße 10/)).toBeInTheDocument();
    expect(within(cards[1]).getByText(/Neue Straße 20/)).toBeInTheDocument();
    expect(within(cards[1]).getByText(/67547/)).toBeInTheDocument();
  });

  test("shows the empty state", async () => {
    const user = userEvent.setup();
    render(<ChangeHistoryDialog applicantId={APPLICANT_ID} loadHistory={vi.fn().mockResolvedValue({ success: true, events: [] })} />);

    await user.click(screen.getByRole("button", { name: "Änderungsverlauf" }));

    expect(await screen.findByText("Keine Änderungen erfasst.")).toBeInTheDocument();
  });

  test("shows a loading state, then the error when loading fails", async () => {
    const user = userEvent.setup();
    let reject!: (value: { success: false; error: string }) => void;
    const loadHistory = vi.fn().mockReturnValue(new Promise((resolve) => (reject = resolve)));
    render(<ChangeHistoryDialog applicantId={APPLICANT_ID} loadHistory={loadHistory} />);

    await user.click(screen.getByRole("button", { name: "Änderungsverlauf" }));
    expect(screen.getByRole("status")).toHaveTextContent("wird geladen");

    reject({ success: false, error: "Der Änderungsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut." });
    expect(await screen.findByRole("alert")).toHaveTextContent("konnte nicht geladen werden");
  });

  test("never renders a technical column name", async () => {
    const user = userEvent.setup();
    render(<ChangeHistoryDialog applicantId={APPLICANT_ID} loadHistory={vi.fn().mockResolvedValue({ success: true, events: EVENTS })} />);

    await user.click(screen.getByRole("button", { name: "Änderungsverlauf" }));
    await screen.findByRole("list", { name: "Änderungen" });

    expect(document.body.textContent).not.toMatch(/postal_code|social_security_number|tax_id|first_name/);
  });
});

describe("StaffEditStateNotice", () => {
  test("shows the block reason and the history trigger", () => {
    render(
      <StaffEditStateNotice
        blockMessage="Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen."
        historyAction={<button type="button">Änderungsverlauf</button>}
      />,
    );

    expect(screen.getByTestId("staff-edit-block-message")).toHaveTextContent("bereits an Zvoove übertragen");
    expect(screen.getByRole("button", { name: "Änderungsverlauf" })).toBeInTheDocument();
    expect(screen.queryByTestId("changed-after-completion")).not.toBeInTheDocument();
  });

  test("shows nothing but the trigger when editing is available", () => {
    render(<StaffEditStateNotice blockMessage={null} historyAction={<button type="button">Änderungsverlauf</button>} />);

    expect(screen.queryByTestId("staff-edit-block-message")).not.toBeInTheDocument();
  });

  test("shows 'Nach Erledigt geändert' when a Lohn correction is newer than the completion", () => {
    render(
      <StaffEditStateNotice
        blockMessage={null}
        lohnChangedAfterCompletion
        historyAction={<button type="button">Änderungsverlauf</button>}
      />,
    );

    expect(screen.getByTestId("changed-after-completion")).toHaveTextContent("Nach Erledigt geändert");
  });
});
