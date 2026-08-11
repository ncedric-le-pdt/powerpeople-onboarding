// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";

const NOT_UPLOADED: OfficeApplicantDocumentItem = {
  requirementId: "22222222-2222-2222-2222-222222222222",
  documentType: "identity_document",
  isRequired: true,
  documentId: null,
  status: null,
  originalFilename: null,
  uploadedAt: null,
  rejectionReason: null,
};

const UPLOADED: OfficeApplicantDocumentItem = {
  requirementId: "33333333-3333-3333-3333-333333333333",
  documentType: "infection_protection_instruction",
  isRequired: true,
  documentId: "44444444-4444-4444-4444-444444444444",
  status: "uploaded",
  originalFilename: "belehrung.pdf",
  uploadedAt: "2026-08-01T14:30:00Z",
  rejectionReason: null,
};

const REJECTED: OfficeApplicantDocumentItem = {
  requirementId: "55555555-5555-5555-5555-555555555555",
  documentType: "residence_permit",
  isRequired: true,
  documentId: "66666666-6666-6666-6666-666666666666",
  status: "rejected",
  originalFilename: "permit.png",
  uploadedAt: "2026-08-02T00:00:00Z",
  rejectionReason: "Bild ist unleserlich",
};

describe("ApplicantDocumentsSection", () => {
  test("an empty document list shows a meaningful message, not blank space", () => {
    render(<ApplicantDocumentsSection documents={[]} />);

    expect(
      screen.getByText("Für diese:n Bewerber:in liegen noch keine Dokumentanforderungen vor."),
    ).toBeInTheDocument();
  });

  test("a required, not-yet-uploaded document shows the German type label and 'Nicht hochgeladen'", () => {
    render(<ApplicantDocumentsSection documents={[NOT_UPLOADED]} />);

    expect(screen.getByText("Ausweisdokument")).toBeInTheDocument();
    expect(screen.getByText("Nicht hochgeladen")).toBeInTheDocument();
  });

  test("an uploaded document shows its status, filename, and upload timestamp", () => {
    render(<ApplicantDocumentsSection documents={[UPLOADED]} />);

    expect(screen.getByText("Hochgeladen")).toBeInTheDocument();
    expect(screen.getByText("01.08.2026, 16:30")).toBeInTheDocument();
  });

  test("a rejected document shows its status and rejection reason, with no action buttons", () => {
    render(<ApplicantDocumentsSection documents={[REJECTED]} />);

    expect(screen.getByText("Abgelehnt")).toBeInTheDocument();
    expect(screen.getByText("Bild ist unleserlich")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Prüfen/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ablehnen/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ersetzen/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Herunterladen/ })).not.toBeInTheDocument();
  });

  test("never renders a storage path or any Storage-internal detail", () => {
    const { container } = render(<ApplicantDocumentsSection documents={[UPLOADED, REJECTED]} />);

    expect(container.textContent).not.toMatch(/applicant-documents\//);
  });

  test("multiple requirements each render as their own row", () => {
    render(<ApplicantDocumentsSection documents={[NOT_UPLOADED, UPLOADED]} />);

    expect(screen.getAllByRole("row")).toHaveLength(3); // header + 2 data rows
  });
});
