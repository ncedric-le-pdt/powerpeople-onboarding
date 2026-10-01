// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardDocumentUpdatesSection } from "@/components/office/dashboard-document-updates-section";
import type { OfficeDocumentUpdateItem } from "@/lib/office/dashboard-service";

const ID = "11111111-1111-1111-1111-111111111111";

const ITEM: OfficeDocumentUpdateItem = {
  applicantId: ID,
  firstName: "Anna",
  lastName: "Muster",
  needsReview: true,
  notificationFailed: false,
  lastActivityAt: "2026-10-01T10:00:00Z",
  manualWorkflowStatus: null,
  documents: [
    { documentType: "work_permit", state: "submitted", notificationFailed: false, since: "2026-10-01T10:00:00Z" },
    { documentType: "school_certificate", state: "waiting", notificationFailed: true, since: "2026-09-30T10:00:00Z" },
  ],
};

describe("DashboardDocumentUpdatesSection", () => {
  test("shows the empty state", () => {
    render(<DashboardDocumentUpdatesSection items={[]} />);
    expect(screen.getByText("Aktuell keine Dokumente in Nachreichung.")).toBeInTheDocument();
  });

  test("one row per applicant summarizing every document with its state", () => {
    render(<DashboardDocumentUpdatesSection items={[ITEM]} />);

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("Arbeitserlaubnis")).toBeInTheDocument();
    expect(screen.getByText("Nachgereicht")).toBeInTheDocument();
    expect(screen.getByText("Schulbescheinigung")).toBeInTheDocument();
    expect(screen.getByText("Nachreichung offen")).toBeInTheDocument();
  });

  test("flags a failed notification email only on the affected document", () => {
    render(<DashboardDocumentUpdatesSection items={[ITEM]} />);
    expect(screen.getAllByText("E-Mail fehlgeschlagen")).toHaveLength(1);
  });

  test("the row links to the normal applicant detail page", () => {
    render(<DashboardDocumentUpdatesSection items={[ITEM]} />);
    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute("href", `/office/applicants/${ID}`);
  });

  test("an applicant manually set to In Nachreichung shows the workflow status when no document is derived", () => {
    render(
      <DashboardDocumentUpdatesSection
        items={[{ ...ITEM, documents: [], needsReview: false, manualWorkflowStatus: "missing_info_requested" }]}
      />,
    );
    expect(screen.getByText("In Nachreichung")).toBeInTheDocument();
  });
});
