// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardKpiCards } from "@/components/office/dashboard-kpi-cards";
import type { OfficeDashboardCounts } from "@/lib/office/dashboard-service";

const COUNTS: OfficeDashboardCounts = {
  new: 3,
  missingInfoRequested: 1,
  supplied: 0,
  exportReady: 4,
};

describe("DashboardKpiCards", () => {
  test("renders all four cards with their German labels and counts", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    expect(screen.getByText("Neu")).toBeInTheDocument();
    expect(screen.getByText("In Nachreichung")).toBeInTheDocument();
    expect(screen.getByText("Nachgereicht")).toBeInTheDocument();
    expect(screen.getByText("Exportbereit")).toBeInTheDocument();

    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
  });

  test("a zero count still renders (a valid count, not hidden)", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    const suppliedLink = screen.getByRole("link", { name: /Nachgereicht/ });
    expect(suppliedLink).toHaveTextContent("0");
  });

  test("each card links to the applicant list filtered by that exact workflow status", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    expect(screen.getByRole("link", { name: /In Nachreichung/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=missing_info_requested",
    );
    expect(screen.getByRole("link", { name: /Nachgereicht/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=supplied",
    );
    expect(screen.getByRole("link", { name: /Exportbereit/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=export_ready",
    );
  });

  test("never exposes a raw enum value as visible text", () => {
    render(<DashboardKpiCards counts={COUNTS} />);

    expect(screen.queryByText("missing_info_requested")).not.toBeInTheDocument();
    expect(screen.queryByText("export_ready")).not.toBeInTheDocument();
  });
});
