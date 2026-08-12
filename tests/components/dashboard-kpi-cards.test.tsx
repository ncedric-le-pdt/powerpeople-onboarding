// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardKpiCards } from "@/components/office/dashboard-kpi-cards";
import type { OfficeDashboardCounts } from "@/lib/office/dashboard-service";

const COUNTS: OfficeDashboardCounts = {
  submitted: 3,
  inReview: 2,
  clarificationRequired: 1,
  applicantCorrected: 0,
  approved: 5,
  exportReady: 4,
};

describe("DashboardKpiCards", () => {
  test("renders all six cards with their German labels and counts", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    expect(screen.getByText("Eingereicht")).toBeInTheDocument();
    expect(screen.getByText("In Prüfung")).toBeInTheDocument();
    expect(screen.getByText("Rückfrage erforderlich")).toBeInTheDocument();
    expect(screen.getByText("Bewerber korrigiert")).toBeInTheDocument();
    expect(screen.getByText("Freigegeben")).toBeInTheDocument();
    expect(screen.getByText("Exportbereit")).toBeInTheDocument();

    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
  });

  test("a zero count still renders (a valid count, not hidden)", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    const correctedLink = screen.getByRole("link", { name: /Bewerber korrigiert/ });
    expect(correctedLink).toHaveTextContent("0");
  });

  test("each card links to the applicant list filtered by that exact workflow status", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    expect(screen.getByRole("link", { name: /In Prüfung/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=in_review",
    );
    expect(screen.getByRole("link", { name: /Rückfrage erforderlich/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=clarification_required",
    );
    expect(screen.getByRole("link", { name: /Exportbereit/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=export_ready",
    );
  });

  test("never exposes a raw enum value as visible text", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    expect(screen.queryByText("in_review")).not.toBeInTheDocument();
    expect(screen.queryByText("clarification_required")).not.toBeInTheDocument();
  });
});
