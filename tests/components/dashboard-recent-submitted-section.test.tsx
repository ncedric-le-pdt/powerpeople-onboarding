// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardRecentSubmittedSection } from "@/components/office/dashboard-recent-submitted-section";
import type { OfficeRecentlySubmittedItem } from "@/lib/office/dashboard-service";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const ITEM: OfficeRecentlySubmittedItem = {
  applicantId: APPLICANT_ID,
  firstName: "Anna",
  lastName: "Muster",
  submittedAt: "2026-08-01T10:00:00Z",
  workflowStatus: "missing_info_requested",
};

describe("DashboardRecentSubmittedSection", () => {
  test("shows the empty-state message when there are no items", () => {
    render(<DashboardRecentSubmittedSection items={[]} />);

    expect(screen.getByText("Keine neuen Einreichungen.")).toBeInTheDocument();
  });

  test("renders the applicant name, submitted timestamp, and workflow status badge", () => {
    render(<DashboardRecentSubmittedSection items={[ITEM]} />);

    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("In Nachreichung")).toBeInTheDocument();
  });

  test("a null workflowStatus renders the not-started dash, not an error", () => {
    render(<DashboardRecentSubmittedSection items={[{ ...ITEM, workflowStatus: null }]} />);

    expect(screen.getByText("–")).toBeInTheDocument();
  });

  test("each row links to the applicant detail page, carrying the section for Previous/Next", () => {
    render(<DashboardRecentSubmittedSection items={[ITEM]} />);

    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute(
      "href",
      `/office/applicants/${APPLICANT_ID}?from=dashboard-recent&pos=0`,
    );
  });
});
