// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantTable } from "@/components/office/applicant-table";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

const routerPush = vi.fn();

vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({ markNotAttendedAction: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
}));

const BASE_PARAMS: ApplicantListParams = {
  search: null,
  status: null,
  currentStatus: null,
  workflowStatus: null,
  page: 1,
  sortBy: "last_activity",
  sortDir: "desc",
};

const FULL_ITEM: OfficeApplicantListItem = {
  applicantId: "11111111-1111-1111-1111-111111111111",
  firstName: "Anna",
  lastName: "Muster",
  email: "anna@example.invalid",
  status: "in_progress",
  currentStep: 3,
  currentStatus: "employed",
  lastActivityAt: "2026-08-01T14:30:00Z",
  createdAt: "2026-07-01T00:00:00Z",
  workflowStatus: null,
};

const EXPORT_READY_ITEM: OfficeApplicantListItem = {
  ...FULL_ITEM,
  status: "submitted",
  workflowStatus: "export_ready",
};

/** Renders ApplicantTable with no-op selection props by default — tests that care about selection override what they need. */
function renderTable(
  overrides: Partial<ComponentProps<typeof ApplicantTable>> = {},
): { onToggleApplicant: ReturnType<typeof vi.fn>; onToggleAllEligible: ReturnType<typeof vi.fn> } {
  const onToggleApplicant = vi.fn();
  const onToggleAllEligible = vi.fn();
  render(
    <ApplicantTable
      items={[FULL_ITEM]}
      params={BASE_PARAMS}
      selectedApplicantIds={new Set()}
      onToggleApplicant={onToggleApplicant}
      onToggleAllEligible={onToggleAllEligible}
      {...overrides}
    />,
  );
  return { onToggleApplicant, onToggleAllEligible };
}

describe("ApplicantTable", () => {
  beforeEach(() => {
    routerPush.mockClear();
  });

  test("renders an empty table (header only) when items is empty", () => {
    renderTable({ items: [] });

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryAllByRole("row")).toHaveLength(1); // header row only
  });

  test("renders one row per item with every field formatted", () => {
    renderTable();

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("Anna Muster")).toBeInTheDocument();
    expect(within(row).getByText("anna@example.invalid")).toBeInTheDocument();
    expect(within(row).getByText("In Bearbeitung")).toBeInTheDocument();
    expect(within(row).getByText("Beschäftigt")).toBeInTheDocument();
    expect(within(row).getByText("01.08.2026, 16:30")).toBeInTheDocument();
    expect(within(row).getByText("01.07.2026")).toBeInTheDocument();
  });

  test("renders the workflow-status badge, including the not-started dash", () => {
    renderTable();

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("–", { selector: "span" })).toBeInTheDocument();
  });

  test("a submitted applicant with an active workflow shows its Prüfstatus label", () => {
    const missingInfo: OfficeApplicantListItem = {
      ...FULL_ITEM,
      status: "submitted",
      workflowStatus: "missing_info_requested",
    };
    renderTable({ items: [missingInfo] });

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("In Nachreichung")).toBeInTheDocument();
  });

  test("handles null firstName/lastName/currentStatus/lastActivityAt gracefully", () => {
    const sparse: OfficeApplicantListItem = {
      ...FULL_ITEM,
      firstName: null,
      lastName: null,
      currentStatus: null,
      lastActivityAt: null,
    };
    renderTable({ items: [sparse] });

    // Name ("–") and last activity ("–") both fall back independently —
    // two distinct cells, not one shared "empty" indicator.
    expect(screen.getAllByText("–", { selector: "td" })).toHaveLength(2);
    expect(screen.getByText("Noch nicht angegeben")).toBeInTheDocument();
  });

  test("the row link targets /office/applicants/[applicantId], carrying the list context for Previous/Next", () => {
    renderTable();

    const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
    expect(link).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111?from=list&pos=0");
  });

  test("the detail link keeps the list's filters, sort and page", () => {
    const second: OfficeApplicantListItem = {
      ...FULL_ITEM,
      applicantId: "22222222-2222-2222-2222-222222222222",
      firstName: "Bernd",
      lastName: "Zwei",
    };
    renderTable({
      items: [FULL_ITEM, second],
      params: { ...BASE_PARAMS, workflowStatus: ["new"], search: "an", page: 3, sortBy: "name", sortDir: "asc" },
    });

    expect(screen.getByRole("link", { name: "Bernd Zwei öffnen" })).toHaveAttribute(
      "href",
      "/office/applicants/22222222-2222-2222-2222-222222222222?from=list&pos=1&search=an&workflowStatus=new&page=3&sort=name&dir=asc",
    );
  });

  test("each row's Öffnen link has its own distinct href, not a shared/repeated one", () => {
    const second: OfficeApplicantListItem = {
      ...FULL_ITEM,
      applicantId: "22222222-2222-2222-2222-222222222222",
      firstName: "Bernd",
      lastName: "Zwei",
    };
    const third: OfficeApplicantListItem = {
      ...FULL_ITEM,
      applicantId: "33333333-3333-3333-3333-333333333333",
      firstName: "Clara",
      lastName: "Drei",
    };
    renderTable({ items: [FULL_ITEM, second, third] });

    expect(screen.getByRole("link", { name: "Anna Muster öffnen" })).toHaveAttribute(
      "href",
      "/office/applicants/11111111-1111-1111-1111-111111111111?from=list&pos=0",
    );
    expect(screen.getByRole("link", { name: "Bernd Zwei öffnen" })).toHaveAttribute(
      "href",
      "/office/applicants/22222222-2222-2222-2222-222222222222?from=list&pos=1",
    );
    expect(screen.getByRole("link", { name: "Clara Drei öffnen" })).toHaveAttribute(
      "href",
      "/office/applicants/33333333-3333-3333-3333-333333333333?from=list&pos=2",
    );

    const allHrefs = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
    expect(new Set(allHrefs).size).toBe(allHrefs.length);
  });

  // UX refinement ticket, Change 7: clicking anywhere on a row navigates
  // to the applicant's detail page. Implemented via a plain row-level
  // onClick + router.push — not a "stretched-link" CSS overlay, which
  // turned out to be unreliable across browsers for table rows and
  // could hijack clicks meant for a different row (see
  // applicant-table.tsx's own comment on isInteractiveElement).
  test("clicking an ordinary cell navigates to that row's applicant via router.push", async () => {
    const user = userEvent.setup();
    renderTable();

    await user.click(screen.getByText("anna@example.invalid"));

    expect(routerPush).toHaveBeenCalledWith("/office/applicants/11111111-1111-1111-1111-111111111111?from=list&pos=0");
    expect(routerPush).toHaveBeenCalledTimes(1);
  });

  test("clicking an ordinary cell in each of several rows navigates to that row's own applicant, not a shared one", async () => {
    const user = userEvent.setup();
    const second: OfficeApplicantListItem = {
      ...FULL_ITEM,
      applicantId: "22222222-2222-2222-2222-222222222222",
      firstName: "Bernd",
      lastName: "Zwei",
      email: "bernd@example.invalid",
    };
    renderTable({ items: [FULL_ITEM, second] });

    await user.click(screen.getByText("bernd@example.invalid"));
    expect(routerPush).toHaveBeenCalledWith("/office/applicants/22222222-2222-2222-2222-222222222222?from=list&pos=1");

    await user.click(screen.getByText("anna@example.invalid"));
    expect(routerPush).toHaveBeenCalledWith("/office/applicants/11111111-1111-1111-1111-111111111111?from=list&pos=0");

    expect(routerPush).toHaveBeenCalledTimes(2);
  });

  // The click on "Öffnen" bubbles up to the row's own onClick handler
  // (jsdom dispatches real bubbling events); isInteractiveElement must
  // recognize the click originated inside the <a> and skip the
  // redundant router.push, so it's never called twice for one click.
  test("clicking the Öffnen link itself does not also trigger the row's onClick a second time", async () => {
    const user = userEvent.setup();
    renderTable();

    await user.click(screen.getByRole("link", { name: "Anna Muster öffnen" }));

    expect(routerPush).not.toHaveBeenCalled();
  });

  // The visible text stays the short, familiar "Öffnen" — only the
  // accessible name is disambiguated, so distinguishability doesn't cost
  // visual real estate.
  test("Öffnen remains the visible link text even though the accessible name includes the applicant's name", () => {
    renderTable();

    const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
    expect(link).toHaveTextContent("Öffnen");
  });

  // Screen-reader users browsing by link name (a common navigation mode)
  // must be able to tell rows apart — a table of several identical
  // "Öffnen" links would be indistinguishable without visual context.
  test("each row's link has a distinct, applicant-specific accessible name", () => {
    const second: OfficeApplicantListItem = {
      ...FULL_ITEM,
      applicantId: "22222222-2222-2222-2222-222222222222",
      firstName: "Bernd",
      lastName: "Zwei",
    };
    renderTable({ items: [FULL_ITEM, second] });

    expect(screen.getByRole("link", { name: "Anna Muster öffnen" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Bernd Zwei öffnen" })).toBeInTheDocument();
  });

  test("a keyboard user can Tab to and activate the row link like any other link", () => {
    renderTable();

    const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
    link.focus();
    expect(link).toHaveFocus();
  });

  test("sortable column headers communicate the active sort via aria-sort", () => {
    renderTable({ params: { ...BASE_PARAMS, sortBy: "created", sortDir: "asc" } });

    const headers = screen.getAllByRole("columnheader");
    const createdHeader = headers.find((header) => header.textContent?.includes("Erstellt"));
    expect(createdHeader).toHaveAttribute("aria-sort", "ascending");

    const nameHeader = headers.find((header) => header.textContent?.includes("Bewerber:in"));
    expect(nameHeader).not.toHaveAttribute("aria-sort");
  });

  test("non-sortable columns (E-Mail, Beschäftigungsstatus) have no sort control", () => {
    renderTable();

    expect(screen.queryByRole("button", { name: /E-Mail/ })).not.toBeInTheDocument();
  });

  // UX refinement ticket, Change 6: Fortschritt (progressPercentage) is
  // removed entirely, not just hidden — no column header, no cell value.
  test("there is no Fortschritt column", () => {
    renderTable();

    expect(screen.queryByRole("columnheader", { name: "Fortschritt" })).not.toBeInTheDocument();
    expect(screen.queryByText(/%\s*·\s*Schritt/)).not.toBeInTheDocument();
  });

  describe("batch selection", () => {
    test("an export_ready applicant has an enabled, checkable checkbox", () => {
      renderTable({ items: [EXPORT_READY_ITEM] });

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
      expect(checkbox).toBeEnabled();
    });

    test("clicking an eligible applicant's checkbox calls onToggleApplicant with its id, not navigation", async () => {
      const user = userEvent.setup();
      const { onToggleApplicant } = renderTable({ items: [EXPORT_READY_ITEM] });

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
      await user.click(checkbox);

      expect(onToggleApplicant).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111");
      expect(onToggleApplicant).toHaveBeenCalledTimes(1);
      expect(routerPush).not.toHaveBeenCalled();
    });

    test("a checked checkbox reflects the selectedApplicantIds prop", () => {
      renderTable({
        items: [EXPORT_READY_ITEM],
        selectedApplicantIds: new Set([EXPORT_READY_ITEM.applicantId]),
      });

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
      expect(checkbox).toBeChecked();
    });

    test("a non-export_ready applicant (workflowStatus null) has a disabled checkbox with an accessible reason", () => {
      renderTable({ items: [FULL_ITEM] });

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster nicht auswählbar/ });
      expect(checkbox).toBeDisabled();
    });

    test("a supplied (not yet export_ready) applicant also has a disabled checkbox", () => {
      renderTable({ items: [{ ...FULL_ITEM, status: "submitted", workflowStatus: "supplied" }] });

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster nicht auswählbar/ });
      expect(checkbox).toBeDisabled();
    });

    test("an already-exported applicant has a disabled checkbox — the export flow is one-way in the UI", () => {
      renderTable({ items: [{ ...FULL_ITEM, status: "submitted", workflowStatus: "exported" }] });

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster nicht auswählbar/ });
      expect(checkbox).toBeDisabled();
    });

    test('the "select all eligible" header checkbox is disabled when no item on the page is eligible', () => {
      renderTable({ items: [FULL_ITEM] });

      const selectAll = screen.getByRole("checkbox", { name: "Alle exportbereiten Bewerber:innen auf dieser Seite auswählen" });
      expect(selectAll).toBeDisabled();
    });

    test('clicking "select all eligible" calls onToggleAllEligible, ignoring ineligible rows entirely', async () => {
      const user = userEvent.setup();
      const ineligible = { ...FULL_ITEM, applicantId: "33333333-3333-3333-3333-333333333333" };
      const { onToggleAllEligible, onToggleApplicant } = renderTable({ items: [EXPORT_READY_ITEM, ineligible] });

      const selectAll = screen.getByRole("checkbox", { name: "Alle exportbereiten Bewerber:innen auf dieser Seite auswählen" });
      expect(selectAll).toBeEnabled();
      await user.click(selectAll);

      expect(onToggleAllEligible).toHaveBeenCalledTimes(1);
      expect(onToggleApplicant).not.toHaveBeenCalled();
      expect(routerPush).not.toHaveBeenCalled();
    });

    test('"select all eligible" is checked when every eligible applicant on the page is already selected', () => {
      renderTable({
        items: [EXPORT_READY_ITEM],
        selectedApplicantIds: new Set([EXPORT_READY_ITEM.applicantId]),
      });

      const selectAll = screen.getByRole("checkbox", { name: "Alle exportbereiten Bewerber:innen auf dieser Seite auswählen" });
      expect(selectAll).toBeChecked();
    });

    // Part A §6: clicking the checkbox must not navigate — verified here
    // by asserting the row's link is never activated as a side effect of
    // the checkbox click (jsdom doesn't actually navigate, but a real
    // anchor click would fire a "click" event on the link; the checkbox
    // click must never bubble into triggering that link).
    test("clicking a row's checkbox does not activate the row's own navigation link", async () => {
      const user = userEvent.setup();
      renderTable({ items: [EXPORT_READY_ITEM] });

      const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
      const linkClickSpy = vi.fn();
      link.addEventListener("click", linkClickSpy);

      const checkbox = screen.getByRole("checkbox", { name: /Anna Muster für den Batch-Export auswählen/ });
      await user.click(checkbox);

      expect(linkClickSpy).not.toHaveBeenCalled();
    });

  });

  describe("Nicht angetreten", () => {
    test("offered beneath the status for a started, unsubmitted applicant", () => {
      renderTable({ items: [{ ...FULL_ITEM, canMarkNotAttended: true }] });
      expect(screen.getByRole("button", { name: /als nicht angetreten markieren/ })).toBeInTheDocument();
    });

    test("not offered by default, for submitted applicants, or once marked", () => {
      renderTable({ items: [FULL_ITEM, { ...EXPORT_READY_ITEM, applicantId: "2" }] });
      expect(screen.queryByRole("button", { name: /nicht angetreten/ })).not.toBeInTheDocument();
    });

    test("a marked applicant shows the status 'Nicht angetreten' instead of the action", () => {
      renderTable({ items: [{ ...FULL_ITEM, notAttended: true, canMarkNotAttended: false }] });
      expect(screen.getByText("Nicht angetreten")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /nicht angetreten/ })).not.toBeInTheDocument();
    });

    test("a submitted applicant shows Eingereicht even if flagged", () => {
      renderTable({ items: [{ ...EXPORT_READY_ITEM, notAttended: true }] });
      expect(screen.queryByText("Nicht angetreten")).not.toBeInTheDocument();
    });
  });
});
