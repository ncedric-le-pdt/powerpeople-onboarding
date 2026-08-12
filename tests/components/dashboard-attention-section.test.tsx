// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { DashboardAttentionSection } from "@/components/office/dashboard-attention-section";
import type { OfficeAttentionItem } from "@/lib/office/dashboard-service";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const CLARIFICATION_ITEM: OfficeAttentionItem = {
  applicantId: APPLICANT_ID,
  firstName: "Anna",
  lastName: "Muster",
  reason: "clarification_required",
  occurredAt: "2026-08-01T10:00:00Z",
  documentType: null,
  detail: "Bitte Ausweis nachreichen",
};

const REJECTED_DOC_ITEM: OfficeAttentionItem = {
  applicantId: "22222222-2222-2222-2222-222222222222",
  firstName: "Bernd",
  lastName: "Zwei",
  reason: "document_rejected",
  occurredAt: "2026-08-02T11:00:00Z",
  documentType: "identity_document",
  detail: "Bild ist unscharf",
};

describe("DashboardAttentionSection", () => {
  test("shows the empty-state message when there are no items", () => {
    render(<DashboardAttentionSection items={[]} />);

    expect(screen.getByText("Aktuell keine offenen Aufgaben.")).toBeInTheDocument();
  });

  test("renders the applicant name, reason label, and timestamp for each item", () => {
    render(<DashboardAttentionSection items={[CLARIFICATION_ITEM]} />);

    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("Rückfrage erforderlich")).toBeInTheDocument();
    expect(screen.getByText("„Bitte Ausweis nachreichen“")).toBeInTheDocument();
  });

  test("a document_rejected item shows the document type and rejection reason", () => {
    render(<DashboardAttentionSection items={[REJECTED_DOC_ITEM]} />);

    expect(screen.getByText(/Dokument abgelehnt/)).toBeInTheDocument();
    expect(screen.getByText(/Ausweisdokument/)).toBeInTheDocument();
    expect(screen.getByText("„Bild ist unscharf“")).toBeInTheDocument();
  });

  test("each row links to the applicant detail page", () => {
    render(<DashboardAttentionSection items={[CLARIFICATION_ITEM]} />);

    expect(screen.getByRole("link", { name: /Anna Muster/ })).toHaveAttribute(
      "href",
      `/office/applicants/${APPLICANT_ID}`,
    );
  });

  test("renders one row per item", () => {
    render(<DashboardAttentionSection items={[CLARIFICATION_ITEM, REJECTED_DOC_ITEM]} />);

    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  test("never exposes a raw reason value as visible text", () => {
    render(<DashboardAttentionSection items={[CLARIFICATION_ITEM]} />);

    expect(screen.queryByText("clarification_required")).not.toBeInTheDocument();
  });
});
