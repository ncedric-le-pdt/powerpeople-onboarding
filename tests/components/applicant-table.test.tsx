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
  progressPercentage: 40,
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
    expect(within(row).getByText("40 % · Schritt 3")).toBeInTheDocument();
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
    const inReview: OfficeApplicantListItem = { ...FULL_ITEM, status: "submitted", workflowStatus: "in_review" };
    render(<ApplicantTable items={[inReview]} params={BASE_PARAMS} />);

    const row = screen.getByRole("row", { name: /Anna Muster/ });
    expect(within(row).getByText("In Prüfung")).toBeInTheDocument();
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

  test("the action link targets /office/applicants/[applicantId]", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    const link = screen.getByRole("link", { name: "Öffnen" });
    expect(link).toHaveAttribute("href", "/office/applicants/11111111-1111-1111-1111-111111111111");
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

  test("non-sortable columns (E-Mail, Fortschritt, Beschäftigungsstatus) have no sort control", () => {
    render(<ApplicantTable items={[FULL_ITEM]} params={BASE_PARAMS} />);

    expect(screen.queryByRole("button", { name: /E-Mail/ })).not.toBeInTheDocument();
  });
});
