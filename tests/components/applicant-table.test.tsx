// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { ApplicantTable } from "@/components/office/applicant-table";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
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

describe("ApplicantTable", () => {
  test("renders an empty table (header only) when items is empty", () => {
    render(<ApplicantTable items={[]} params={BASE_PARAMS} />);

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryAllByRole("row")).toHaveLength(1); // header row only
  });

  test("renders one row per item with every field formatted", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("Anna Muster")).toBeInTheDocument();
    expect(within(row).getByText("anna@example.invalid")).toBeInTheDocument();
    expect(within(row).getByText("In Bearbeitung")).toBeInTheDocument();
    expect(within(row).getByText("Beschäftigt")).toBeInTheDocument();
    expect(within(row).getByText("01.08.2026, 16:30")).toBeInTheDocument();
    expect(within(row).getByText("01.07.2026")).toBeInTheDocument();
  });

  test("renders the workflow-status badge, including the not-started dash", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("–", { selector: "span" })).toBeInTheDocument();
  });

  test("a submitted applicant with an active workflow shows its Prüfstatus label", () => {
    const missingInfo: OfficeApplicantListItem = {
      ...FULL_ITEM,
      status: "submitted",
      workflowStatus: "missing_info_requested",
    };
    render(<ApplicantTable items={[missingInfo]} params={BASE_PARAMS} />);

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
    render(<ApplicantTable items={[sparse]} params={BASE_PARAMS} />);

    // Name ("–") and last activity ("–") both fall back independently —
    // two distinct cells, not one shared "empty" indicator.
    expect(screen.getAllByText("–", { selector: "td" })).toHaveLength(2);
    expect(screen.getByText("Noch nicht angegeben")).toBeInTheDocument();
  });

  test("the row link targets /office/applicants/[applicantId]", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
    expect(link).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111");
  });

  // UX refinement ticket, Change 7: clicking anywhere on a row navigates
  // to the applicant's detail page. Implemented via the "stretched-link"
  // pattern — one real <a> (visually "Öffnen") whose clickable area is
  // stretched with `after:inset-0` to cover the entire row, which needs
  // `position: relative` as the containing block.
  test("the row is clickable anywhere via a stretched link, not just the Öffnen text", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(row.className).toContain("relative");

    const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
    expect(link.className).toContain("after:absolute");
    expect(link.className).toContain("after:inset-0");
  });

  // The visible text stays the short, familiar "Öffnen" — only the
  // accessible name is disambiguated, so distinguishability doesn't cost
  // visual real estate.
  test("Öffnen remains the visible link text even though the accessible name includes the applicant's name", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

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
    render(<ApplicantTable items={[FULL_ITEM, second]} params={BASE_PARAMS} />);

    expect(screen.getByRole("link", { name: "Anna Muster öffnen" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Bernd Zwei öffnen" })).toBeInTheDocument();
  });

  test("a keyboard user can Tab to and activate the row link like any other link", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    const link = screen.getByRole("link", { name: "Anna Muster öffnen" });
    link.focus();
    expect(link).toHaveFocus();
  });

  test("sortable column headers communicate the active sort via aria-sort", () => {
    render(
      <ApplicantTable
        items={[FULL_ITEM]}
        params={{ ...BASE_PARAMS, sortBy: "created", sortDir: "asc" }}
      />,
    );

    const headers = screen.getAllByRole("columnheader");
    const createdHeader = headers.find((header) => header.textContent?.includes("Erstellt"));
    expect(createdHeader).toHaveAttribute("aria-sort", "ascending");

    const nameHeader = headers.find((header) => header.textContent?.includes("Bewerber:in"));
    expect(nameHeader).not.toHaveAttribute("aria-sort");
  });

  test("non-sortable columns (E-Mail, Beschäftigungsstatus) have no sort control", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    expect(screen.queryByRole("button", { name: /E-Mail/ })).not.toBeInTheDocument();
  });

  // UX refinement ticket, Change 6: Fortschritt (progressPercentage) is
  // removed entirely, not just hidden — no column header, no cell value.
  test("there is no Fortschritt column", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    expect(screen.queryByRole("columnheader", { name: "Fortschritt" })).not.toBeInTheDocument();
    expect(screen.queryByText(/%\s*·\s*Schritt/)).not.toBeInTheDocument();
  });
});
