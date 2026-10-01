// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardKpiCards } from "@/components/office/dashboard-kpi-cards";
import type { OfficeDashboardCounts } from "@/lib/office/dashboard-service";

const COUNTS: OfficeDashboardCounts = {
  new: 3,
  missingInfoRequested: 1,
  supplied: 2,
  exportReady: 4,
};

describe("DashboardKpiCards", () => {
  test("renders exactly three cards — Neu, Aktualisierung, Exportbereit — never a separate In Nachreichung/Nachgereicht card", () => {
    render(<DashboardKpiCards counts={COUNTS} aktualisierungCount={5} />);

    expect(screen.getByText("Neu")).toBeInTheDocument();
    expect(screen.getByText("Aktualisierung")).toBeInTheDocument();
    expect(screen.getByText("Exportbereit")).toBeInTheDocument();
    expect(screen.queryByText("In Nachreichung")).not.toBeInTheDocument();
    expect(screen.queryByText("Nachgereicht")).not.toBeInTheDocument();
    expect(screen.getAllByRole("link")).toHaveLength(3);
  });

  test("Aktualisierung's count is the document-update queue size, not a workflow-status sum", () => {
    render(<DashboardKpiCards counts={COUNTS} aktualisierungCount={5} />);

    const aktualisierungLink = screen.getByRole("link", { name: /Aktualisierung/ });
    expect(aktualisierungLink).toHaveTextContent("5");
  });

  test("a zero count still renders (a valid count, not hidden)", () => {
    render(<DashboardKpiCards counts={{ ...COUNTS, new: 0 }} aktualisierungCount={5} />);

    const newLink = screen.getByRole("link", { name: /Neu/ });
    expect(newLink).toHaveTextContent("0");
  });

  test("Neu and Exportbereit link to the applicant list filtered by their single workflow status; Aktualisierung opens the dedicated queue page", () => {
    render(<DashboardKpiCards counts={COUNTS} aktualisierungCount={5} />);

    expect(screen.getByRole("link", { name: /Neu/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=new",
    );
    expect(screen.getByRole("link", { name: /Aktualisierung/ })).toHaveAttribute(
      "href",
      "/office/updates",
    );
    expect(screen.getByRole("link", { name: /Exportbereit/ })).toHaveAttribute(
      "href",
      "/office/applicants?workflowStatus=export_ready",
    );
  });

  test("never exposes a raw enum value as visible text", () => {
    render(<DashboardKpiCards counts={COUNTS} aktualisierungCount={5} />);

    expect(screen.queryByText("missing_info_requested")).not.toBeInTheDocument();
    expect(screen.queryByText("export_ready")).not.toBeInTheDocument();
  });
});
