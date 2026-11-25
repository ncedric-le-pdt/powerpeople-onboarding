// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArchiveTable } from "@/components/office/archive-table";
import { describeArchiveDateDetails } from "@/lib/office/archive-labels";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/archive/actions", () => ({ restoreApplicantAction: vi.fn() }));

// Archived 24.11.2026 03:03 with 15 inactivity days credited: review due 09.12.2026 (not archive date + 30 days).
const ITEM: ArchivedApplicantItem = {
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  email: "anna@example.invalid",
  branch: "Mannheim",
  personalnummer: "100123",
  operationalOutcome: "active",
  exported: false,
  exportedAt: null,
  archivedAt: "2026-11-24T02:03:00Z",
  lifecycleStage: "archive",
  inactivityDays: 15,
  creditedArchiveDays: 15,
  remainingArchiveDays: 15,
  archiveSource: "auto_export",
  retentionReviewDueAt: "2026-12-09T02:03:00Z",
  retentionStatus: "archived_waiting",
  retentionHandedOffAt: null,
  archiveReason: null,
  reactivationCount: 0,
  lastReactivationType: null,
  daysArchived: 0,
  handoffStatus: null,
  handoffAssessedAt: null,
  activeHolds: 0,
  openIssues: [],
  reviewStatus: "none",
  reviewHistory: [],
};

function row() {
  return screen.getByRole("row", { name: /Anna Muster/ });
}
const dateButton = () => within(row()).getByRole("button", { name: /Details zur Archivierung/ });

describe("compact archive date cell", () => {
  test("shows only the date and time by default; the explanation is not visible and adds no lines", () => {
    render(<ArchiveTable items={[ITEM]} />);
    expect(dateButton()).toHaveTextContent(/^24\.11\.2026, \d\d:\d\d$/);
    expect(within(row()).getByTestId("archive-date-details")).not.toBeVisible();
    expect(within(row()).getByRole("tooltip", { hidden: true })).not.toBeVisible();
  });

  test("hover shows days in archive, credited inactivity, remaining days and the archiving reason", async () => {
    const user = userEvent.setup();
    render(<ArchiveTable items={[ITEM]} />);
    await user.hover(dateButton());
    const tooltip = within(row()).getByRole("tooltip");
    expect(tooltip).toBeVisible();
    expect(tooltip).toHaveTextContent("0 Tage im Archiv");
    expect(tooltip).toHaveTextContent("15 Tage Inaktivität angerechnet");
    expect(tooltip).toHaveTextContent("noch 15 Tage im Archiv");
    expect(tooltip).toHaveTextContent("automatisch: keine Office-Aktivität");
    await user.unhover(dateButton());
    expect(tooltip).not.toBeVisible();
  });

  test("keyboard focus shows it, Escape closes it, and the trigger describes itself with the tooltip", async () => {
    const user = userEvent.setup();
    render(<ArchiveTable items={[ITEM]} />);
    await user.tab();
    // tab to the date button (Name link comes first)
    while (document.activeElement !== dateButton()) await user.tab();
    const tooltip = within(row()).getByRole("tooltip");
    expect(tooltip).toBeVisible();
    expect(dateButton()).toHaveAccessibleDescription(/15 Tage Inaktivität angerechnet/);
    await user.keyboard("{Escape}");
    expect(tooltip).not.toBeVisible();
  });

  test("tap (touch) toggles it and a tap elsewhere closes it", () => {
    render(<ArchiveTable items={[ITEM]} />);
    const tooltip = within(row()).getByRole("tooltip", { hidden: true });
    fireEvent.click(dateButton());
    expect(tooltip).toBeVisible();
    expect(dateButton()).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerDown(document.body);
    expect(tooltip).not.toBeVisible();
    fireEvent.click(dateButton());
    fireEvent.click(dateButton());
    expect(tooltip).not.toBeVisible();
  });

  test("a manual archive names its reason; reactivations and a past archive period stay explained", () => {
    expect(
      describeArchiveDateDetails({ ...ITEM, archiveSource: "manual", archiveReason: "Bewerber hat abgesagt", creditedArchiveDays: 0, lifecycleStage: "retention", reactivationCount: 2, daysArchived: 1 }),
    ).toEqual(["1 Tag im Archiv", "manuell: Bewerber hat abgesagt", "2× zuvor reaktiviert"]);
  });
});

describe("Aufbewahrung column", () => {
  test("heading shows the exact general tooltip (hover, focus and tap)", async () => {
    const user = userEvent.setup();
    render(<ArchiveTable items={[ITEM]} />);
    const header = screen.getByRole("columnheader", { name: /Aufbewahrung/ });
    const trigger = within(header).getByRole("button", { name: "Hinweis zur Aufbewahrung" });
    const tooltip = within(header).getByRole("tooltip", { hidden: true });
    expect(tooltip).toHaveTextContent("Archiviert – Aufbewahrungsprüfung nach 30 Tagen");
    expect(tooltip.textContent).toBe("Archiviert – Aufbewahrungsprüfung nach 30 Tagen");
    expect(tooltip).not.toBeVisible();
    await user.hover(trigger);
    expect(tooltip).toBeVisible();
    await user.unhover(trigger);
    act(() => trigger.focus());
    expect(tooltip).toBeVisible();
    act(() => trigger.blur());
    expect(tooltip).not.toBeVisible();
    fireEvent.click(trigger);
    expect(tooltip).toBeVisible();
  });

  test("each row shows its own archive and review date, not repeating the general rule", () => {
    render(<ArchiveTable items={[ITEM]} />);
    expect(within(row()).getByTestId("aufbewahrung-dates")).toHaveTextContent("Aktuelle Archivierung seit 24.11.2026 · Prüfung ab 09.12.2026");
    expect(row()).not.toHaveTextContent("Aufbewahrungsprüfung nach 30 Tagen");
  });

  test("the review date is the backend's, so credited inactivity shortens it; a plain +30 days is never computed", () => {
    render(
      <ArchiveTable
        items={[
          ITEM,
          { ...ITEM, applicantId: "22222222-2222-2222-2222-222222222222", firstName: "Berta", creditedArchiveDays: 0, retentionReviewDueAt: "2026-12-24T02:03:00Z" },
          { ...ITEM, applicantId: "33333333-3333-3333-3333-333333333333", firstName: "Carla", creditedArchiveDays: 29, retentionReviewDueAt: "2026-11-25T02:03:00Z" },
        ]}
      />,
    );
    const dates = screen.getAllByTestId("aufbewahrung-dates").map((el) => el.textContent);
    expect(dates).toEqual([
      "Aktuelle Archivierung seit 24.11.2026 · Prüfung ab 09.12.2026",
      "Aktuelle Archivierung seit 24.11.2026 · Prüfung ab 24.12.2026",
      "Aktuelle Archivierung seit 24.11.2026 · Prüfung ab 25.11.2026",
    ]);
    // the tooltip's credited days belong to the same row as its review date
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]).getByTestId("archive-date-details")).toHaveTextContent("15 Tage Inaktivität angerechnet");
    expect(within(rows[1]).getByTestId("archive-date-details")).not.toHaveTextContent("angerechnet");
  });

  test("a non-waiting status is still named in the row", () => {
    render(<ArchiveTable items={[{ ...ITEM, retentionStatus: "blocked_hold" }]} />);
    expect(row()).toHaveTextContent("Aufbewahrungssperre aktiv");
  });

  test("Lohn (readOnly) renders the same cells without row actions", () => {
    render(<ArchiveTable items={[ITEM]} readOnly detailLink={{ base: "/lohn/archive" }} />);
    expect(within(row()).getByTestId("aufbewahrung-dates")).toBeInTheDocument();
    expect(dateButton()).toBeInTheDocument();
    expect(within(row()).queryByRole("button", { name: /wiederherstellen/ })).not.toBeInTheDocument();
  });
});
