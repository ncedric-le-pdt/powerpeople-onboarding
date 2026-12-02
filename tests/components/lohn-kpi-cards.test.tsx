// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { LohnKpiCards } from "@/components/lohn/lohn-kpi-cards";
import { LohnReviewRows } from "@/components/lohn/lohn-review-rows";
import type { LohnReviewListItem } from "@/lib/lohn/review-service";

describe("LohnKpiCards", () => {
  test("shows Exportiert, Nachreichung offen and Erledigt with their counts, each linking to its list", () => {
    render(<LohnKpiCards counts={{ exported: 4, recent: 2, completed: 9, pending: 3, nachreichung: 5, outstandingItems: 7 }} />);

    expect(screen.getByRole("link", { name: /Exportiert/ })).toHaveAttribute("href", "/lohn/exported");
    expect(screen.getByRole("link", { name: /Nachreichung offen/ })).toHaveAttribute("href", "/lohn/recent");
    expect(screen.getByRole("link", { name: /Erledigt/ })).toHaveAttribute("href", "/lohn/completed");
    expect(screen.getByRole("link", { name: /Exportiert/ })).toHaveTextContent("4");
    expect(screen.getByRole("link", { name: /Nachreichung offen/ })).toHaveTextContent("5");
    expect(screen.getByRole("link", { name: /Erledigt/ })).toHaveTextContent("9");
    expect(screen.getAllByRole("link")).toHaveLength(3);
  });
});

const BASE: LohnReviewListItem = {
  applicantId: "app-1",
  firstName: "Anna",
  lastName: "Beispiel",
  state: "exported",
  exportedAt: "2026-10-01T10:00:00Z",
  lastCompletedAt: null,
  lastDocumentExportAt: null,
  newDocumentCount: 0,
  outstandingCount: 0,
  activityAt: "2026-10-01T10:00:00Z",
  personalnummer: null,
};

describe("LohnReviewRows", () => {
  test("links each row to the Lohn applicant page, not the Office one", () => {
    render(<LohnReviewRows items={[BASE]} />);
    expect(screen.getByRole("link", { name: /Anna Beispiel/ })).toHaveAttribute("href", "/lohn/applicants/app-1");
  });

  test("describes each state differently, and counts new documents for Nachreichung offen", () => {
    render(
      <LohnReviewRows
        items={[
          BASE,
          { ...BASE, applicantId: "app-2", state: "recent", newDocumentCount: 1 },
          { ...BASE, applicantId: "app-3", state: "recent", newDocumentCount: 3 },
          { ...BASE, applicantId: "app-4", state: "completed" },
        ]}
      />,
    );
    expect(screen.getByText(/^Exportiert /)).toBeInTheDocument();
    expect(screen.getByText("1 neues Dokument")).toBeInTheDocument();
    expect(screen.getByText("3 neue Dokumente")).toBeInTheDocument();
    expect(screen.getByText(/^Erledigt /)).toBeInTheDocument();
  });

  test("Nachreichung-offen rows show the new-document count as a badge, with the date as plain metadata", () => {
    render(<LohnReviewRows items={[{ ...BASE, state: "recent", newDocumentCount: 2 }, { ...BASE, applicantId: "app-5" }]} />);
    const badge = screen.getByTestId("lohn-new-documents-badge");
    expect(badge).toHaveTextContent(/^2 neue Dokumente$/);
    expect(badge.className).toContain("bg-brand-pink/10");
    // Only the count is badged: the date is a sibling, not part of the badge, and other states have no badge.
    expect(badge.nextElementSibling?.nextElementSibling?.textContent).toMatch(/\d{2}\.\d{2}\.\d{4}/);
    expect(screen.getAllByTestId("lohn-new-documents-badge")).toHaveLength(1);
  });
});
