// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeletionReviewTable } from "@/components/office/deletion-review-table";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";

const { restoreMock } = vi.hoisted(() => ({ restoreMock: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/app/office/(dashboard)/archive/actions", () => ({
  restoreApplicantAction: restoreMock,
  resolveRetentionReviewAction: vi.fn(),
}));

const item = (n: number): ArchivedApplicantItem => ({
  applicantId: `00000000-0000-0000-0000-00000000000${n}`,
  firstName: `Person${n}`,
  lastName: "Test",
  email: `p${n}@example.invalid`,
  branch: "Mannheim",
  personalnummer: `10000${n}`,
  operationalOutcome: "active",
  exported: true,
  exportedAt: "2026-10-01T10:00:00Z",
  archivedAt: "2026-10-10T10:00:00Z",
  lifecycleStage: "deletion_review",
  inactivityDays: 41,
  creditedArchiveDays: 36,
  remainingArchiveDays: 0,
  archiveSource: "auto_export",
  retentionReviewDueAt: "2026-11-09T10:00:00Z",
  retentionStatus: "handed_off",
  retentionHandedOffAt: "2026-11-09T11:00:00Z",
  archiveReason: null,
  reactivationCount: 0,
  lastReactivationType: null,
  daysArchived: 41,
  handoffStatus: "ready_for_review",
  handoffAssessedAt: "2026-11-09T11:00:00Z",
  activeHolds: 0,
  openIssues: [],
  reviewStatus: "none",
  reviewHistory: [],
});

const ITEMS = [item(1), item(2), item(3)];
const rowBoxes = () => screen.getAllByTestId("select-row") as HTMLInputElement[];
const count = () => screen.getByTestId("selection-count");
const del = () => screen.getByTestId("bulk-action-delete");

afterEach(() => vi.restoreAllMocks());

describe("Löschprüfung selection", () => {
  test("one checkbox per applicant, a select-all for the page, a count and a visible Löschen button", () => {
    render(<DeletionReviewTable items={ITEMS} />);
    expect(rowBoxes()).toHaveLength(3);
    expect(screen.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Person1 Test auswählen" })).toBeInTheDocument();
    expect(count()).toHaveTextContent("Keine Person ausgewählt");
    expect(del()).toBeVisible();
    expect(del()).toHaveTextContent("Löschen (0)");
  });

  test("selecting and deselecting individual applicants updates the count", async () => {
    const user = userEvent.setup();
    render(<DeletionReviewTable items={ITEMS} />);
    await user.click(screen.getByRole("checkbox", { name: "Person1 Test auswählen" }));
    expect(count()).toHaveTextContent("1 Person ausgewählt");
    await user.click(screen.getByRole("checkbox", { name: "Person3 Test auswählen" }));
    expect(count()).toHaveTextContent("2 Personen ausgewählt");
    expect(del()).toHaveTextContent("Löschen (2)");
    await user.click(screen.getByRole("checkbox", { name: "Person1 Test auswählen" }));
    expect(count()).toHaveTextContent("1 Person ausgewählt");
    expect(rowBoxes().map((b) => b.checked)).toEqual([false, false, true]);
  });

  test("select-all selects every row of the page, shows the partial state, and clears again", async () => {
    const user = userEvent.setup();
    render(<DeletionReviewTable items={ITEMS} />);
    const all = screen.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }) as HTMLInputElement;
    await user.click(rowBoxes()[0]);
    expect(all.indeterminate).toBe(true);
    expect(all.checked).toBe(false);
    await user.click(all); // partial -> select every row
    expect(rowBoxes().every((b) => b.checked)).toBe(true);
    expect(all.checked).toBe(true);
    expect(all.indeterminate).toBe(false);
    expect(count()).toHaveTextContent("3 Personen ausgewählt");
    await user.click(all); // all -> none
    expect(rowBoxes().every((b) => !b.checked)).toBe(true);
    expect(count()).toHaveTextContent("Keine Person ausgewählt");
  });

  test("selected rows are marked for assistive technology", async () => {
    const user = userEvent.setup();
    render(<DeletionReviewTable items={ITEMS} />);
    await user.click(rowBoxes()[1]);
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((r) => r.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
  });

  test("a changed page drops stale selections: only ids that are on screen can be selected", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<DeletionReviewTable items={ITEMS} />);
    await user.click(rowBoxes()[0]);
    await user.click(rowBoxes()[2]);
    expect(count()).toHaveTextContent("2 Personen ausgewählt");
    rerender(<DeletionReviewTable items={[item(2), item(4)]} />);
    expect(count()).toHaveTextContent("Keine Person ausgewählt");
    expect(rowBoxes().every((b) => !b.checked)).toBe(true);
    await user.click(rowBoxes()[1]);
    expect(count()).toHaveTextContent("1 Person ausgewählt");
  });

  test("an empty page has a disabled select-all and no Löschen count", () => {
    render(<DeletionReviewTable items={[]} />);
    expect(screen.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" })).toBeDisabled();
    expect(del()).toHaveTextContent("Löschen (0)");
  });
});

describe("the Löschen button is permanently unavailable", () => {
  test("it is disabled with zero, some and all rows selected and explains why", async () => {
    const user = userEvent.setup();
    render(<DeletionReviewTable items={ITEMS} />);
    expect(del()).toBeDisabled();
    await user.click(rowBoxes()[0]);
    expect(del()).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }));
    expect(del()).toBeDisabled();
    expect(del()).toHaveTextContent("Löschen (3)");
    expect(screen.getByText(/Löschen ist noch nicht verfügbar/)).toBeVisible();
    expect(screen.getByText(/nicht freigegeben/)).toBeVisible();
    expect(del()).toHaveAccessibleDescription(/noch nicht verfügbar/);
  });

  test("clicking it does nothing: no request, no server action", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    render(<DeletionReviewTable items={ITEMS} />);
    await user.click(screen.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }));
    await user.click(del());
    await user.click(del());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(restoreMock).not.toHaveBeenCalled();
    expect(count()).toHaveTextContent("3 Personen ausgewählt"); // nothing was removed or changed
    expect(rowBoxes()).toHaveLength(3);
  });

  test("selecting applicants never calls anything, and the only working row action stays restore", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    render(<DeletionReviewTable items={ITEMS} />);
    await user.click(rowBoxes()[0]);
    await user.click(screen.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }));
    expect(fetchSpy).not.toHaveBeenCalled();
    const row = screen.getAllByRole("row")[1];
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    expect(within(row).getByRole("button", { name: /wiederherstellen/ })).toBeInTheDocument();
  });
});
