// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { OfficeDocumentHistoryItem } from "@/lib/office/document-review-service";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  verifyDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const NOT_UPLOADED: OfficeApplicantDocumentItem = {
  requirementId: "22222222-2222-2222-2222-222222222222",
  documentType: "infection_protection_instruction",
  isRequired: true,
  documentId: null,
  status: null,
  originalFilename: null,
  uploadedAt: null,
  rejectionReason: null,
};

const UPLOADED: OfficeApplicantDocumentItem = {
  requirementId: "33333333-3333-3333-3333-333333333333",
  documentType: "university_enrollment_certificate",
  isRequired: false,
  documentId: "44444444-4444-4444-4444-444444444444",
  status: "uploaded",
  originalFilename: "belehrung.pdf",
  uploadedAt: "2026-08-01T14:30:00Z",
  rejectionReason: null,
};

const VERIFIED: OfficeApplicantDocumentItem = {
  requirementId: "88888888-8888-8888-8888-888888888888",
  documentType: "school_certificate",
  isRequired: false,
  documentId: "99999999-9999-9999-9999-999999999999",
  status: "verified",
  originalFilename: "zeugnis.pdf",
  uploadedAt: "2026-08-03T00:00:00Z",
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

const PENDING_UPLOAD: OfficeApplicantDocumentItem = {
  requirementId: "11111111-1111-1111-1111-111111111111",
  documentType: "work_permit",
  isRequired: false,
  documentId: "aaaaaaaa-1111-1111-1111-111111111111",
  status: "pending_upload",
  originalFilename: "arbeitserlaubnis.pdf",
  uploadedAt: "2026-08-04T00:00:00Z",
  rejectionReason: null,
};

const HISTORY_ENTRY: OfficeDocumentHistoryItem = {
  documentId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  requirementId: "55555555-5555-5555-5555-555555555555",
  documentType: "residence_permit",
  status: "superseded",
  originalFilename: "old-permit.png",
  uploadedAt: "2026-07-01T00:00:00Z",
  verifiedAt: null,
  rejectedAt: "2026-07-02T00:00:00Z",
  rejectionReason: "Falsches Dokument",
};

describe("ApplicantDocumentsSection", () => {
  test("an empty document list shows a meaningful message, not blank space", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[]} history={[]} />);

    expect(
      screen.getByText("Für diese:n Bewerber:in liegen noch keine Dokumentanforderungen vor."),
    ).toBeInTheDocument();
  });

  test("a required, not-yet-uploaded document shows the type label, 'Nicht hochgeladen', and no row actions", () => {
    render(<ApplicantDocumentsSection canResolveDocuments applicantId={APPLICANT_ID} documents={[NOT_UPLOADED]} history={[]} />);

    // Scoped to the table — the "Fehlende Dokumente" summary above it
    // (P1-B) names the same document type.
    const table = screen.getByRole("table");
    expect(within(table).getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
    expect(screen.getByText("Nicht hochgeladen")).toBeInTheDocument();
    // Scoped to the document row itself — the section as a whole now
    // also renders the "Nachreichung anfordern"/"Kommunikationsverlauf"
    // buttons, which are unrelated to this specific row's own actions.
    const row = within(table).getByText("Infektionsschutzbelehrung").closest("tr")!;
    // The only row action for a not-yet-uploaded document is "Nicht erforderlich".
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Nicht erforderlich"]);
  });

  test("an uploaded (reviewable) document shows Öffnen, Als geprüft markieren, and Ablehnen", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED]} history={[]} />);

    expect(screen.getByText("Hochgeladen")).toBeInTheDocument();
    expect(screen.getByText("01.08.2026, 16:30")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als geprüft markieren" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ablehnen" })).toBeInTheDocument();
  });

  test("a verified document shows only Öffnen — no review actions on an already-reviewed document", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[VERIFIED]} history={[]} />);

    expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Als geprüft markieren" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
  });

  test("a rejected document shows its rejection reason and only the Öffnen action", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[REJECTED]} history={[]} />);

    expect(screen.getByText("Abgelehnt")).toBeInTheDocument();
    expect(screen.getByText(/Ablehnungsgrund:/)).toBeInTheDocument();
    expect(screen.getByText("Bild ist unleserlich")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Als geprüft markieren" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
  });

  test("history for a requirement renders read-only, with no actions of its own", () => {
    render(
      <ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[REJECTED]} history={[HISTORY_ENTRY]} />,
    );

    expect(screen.getByText("Verlauf")).toBeInTheDocument();
    expect(screen.getByText("old-permit.png")).toBeInTheDocument();
    expect(screen.getByText(/Falsches Dokument/)).toBeInTheDocument();
  });

  test("a requirement with no history shows no Verlauf block", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED]} history={[]} />);

    expect(screen.queryByText("Verlauf")).not.toBeInTheDocument();
  });

  test("never renders a storage path or any Storage-internal detail", () => {
    const { container } = render(
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        documents={[UPLOADED, REJECTED]}
        history={[HISTORY_ENTRY]}
      />,
    );

    expect(container.textContent).not.toMatch(/applicant-documents\//);
  });

  test("multiple requirements each render as their own row", () => {
    render(
      <ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[NOT_UPLOADED, UPLOADED]} history={[]} />,
    );

    const rows = screen.getAllByRole("row");
    expect(within(rows[1]).getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
    expect(within(rows[2]).getByText("Immatrikulationsbescheinigung")).toBeInTheDocument();
  });
});

// Ampel status icons: purely decorative (aria-hidden), placed beside
// the existing status text (formatDocumentStatusLabel) — never a
// replacement for it, and every document_status_enum value Office can
// see (pending_upload/uploaded/verified/rejected, plus "no document at
// all") stays spelled out in text regardless of the icon.
describe("ApplicantDocumentsSection — Ampel status icons", () => {
  function iconNextTo(text: string): SVGElement {
    const textNode = screen.getByText(text);
    const icon = textNode.parentElement?.querySelector("svg");
    if (!icon) throw new Error(`No icon found next to text "${text}"`);
    return icon;
  }

  test("a not-yet-uploaded document shows a red icon next to 'Nicht hochgeladen'", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[NOT_UPLOADED]} history={[]} />);

    const icon = iconNextTo("Nicht hochgeladen");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-red-600");
  });

  test("an uploaded document shows a green icon next to 'Hochgeladen' — successfully uploaded reads as done, regardless of Office review state", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED]} history={[]} />);

    const icon = iconNextTo("Hochgeladen");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-emerald-600");
  });

  test("a verified document shows a green icon next to 'Geprüft'", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[VERIFIED]} history={[]} />);

    const icon = iconNextTo("Geprüft");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-emerald-600");
  });

  test("a rejected document shows a red icon next to 'Abgelehnt'", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[REJECTED]} history={[]} />);

    const icon = iconNextTo("Abgelehnt");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-red-600");
  });

  test("a pending-upload document shows an amber icon next to its existing status text", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[PENDING_UPLOAD]} history={[]} />);

    const icon = iconNextTo("Upload noch nicht bestätigt");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-amber-600");
  });

  test("a pending-upload document does not present its prepare time as an upload time", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[PENDING_UPLOAD]} history={[]} />);

    expect(screen.getByText(/^Nicht abgeschlossen \(gestartet /)).toBeInTheDocument();
  });

  test("a confirmed upload still shows its plain upload time", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED]} history={[]} />);

    expect(screen.queryByText(/Nicht abgeschlossen/)).not.toBeInTheDocument();
  });

  test("a pending-upload required document stays listed as missing", () => {
    render(
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        documents={[{ ...PENDING_UPLOAD, documentType: "infection_protection_instruction", isRequired: true }]}
        history={[]}
      />,
    );

    expect(screen.getByText("Fehlende Dokumente:", { exact: false }).closest("p")).toHaveTextContent("Infektionsschutzbelehrung");
  });
});

describe("ApplicantDocumentsSection — missing-documents summary (P1-B)", () => {
  test("every visually required document uploaded or verified: 'Alle erforderlichen Dokumente wurden hochgeladen.'", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED, VERIFIED]} history={[]} />);

    expect(screen.getByText("Alle erforderlichen Dokumente wurden hochgeladen.")).toBeInTheDocument();
    expect(screen.queryByText(/Fehlende Dokumente/)).not.toBeInTheDocument();
  });

  test("a missing and a rejected document are both listed as missing", () => {
    render(
      <ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[NOT_UPLOADED, REJECTED, UPLOADED]} history={[]} />,
    );

    const summary = screen.getByText("Fehlende Dokumente:", { exact: false }).closest("p")!;
    expect(summary).toHaveTextContent("Fehlende Dokumente: Infektionsschutzbelehrung, Aufenthaltstitel");
    expect(summary).not.toHaveTextContent("Immatrikulationsbescheinigung");
    expect(screen.queryByText("Alle erforderlichen Dokumente wurden hochgeladen.")).not.toBeInTheDocument();
  });

  test("no requirements at all renders no summary", () => {
    render(<ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[]} history={[]} />);

    expect(screen.queryByText(/Fehlende Dokumente/)).not.toBeInTheDocument();
    expect(screen.queryByText("Alle erforderlichen Dokumente wurden hochgeladen.")).not.toBeInTheDocument();
  });

  test("Nicht erforderlich: offered per document; a marked document shows the status, keeps its actions and drops from the missing list", () => {
    render(
      <ApplicantDocumentsSection
        canResolveDocuments
        applicantId={APPLICANT_ID}
        documents={[NOT_UPLOADED, { ...UPLOADED, notRequired: true }]}
        history={[]}
      />,
    );

    // Unmarked row offers the action; the marked row shows the status instead.
    expect(screen.getAllByRole("button", { name: "Nicht erforderlich" })).toHaveLength(1);
    expect(screen.getByText("Nicht erforderlich", { selector: "span" })).toBeInTheDocument();
    // The marked document's own Öffnen action is untouched.
    expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
  });

  test("an ordinary Office user is offered no Nicht erforderlich, keeps the review actions and sees the status", () => {
    render(
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        documents={[NOT_UPLOADED, { ...UPLOADED, notRequired: true }]}
        history={[]}
      />,
    );

    expect(screen.queryByRole("button", { name: "Nicht erforderlich" })).not.toBeInTheDocument();
    expect(screen.getByText("Nicht erforderlich", { selector: "span" })).toBeInTheDocument();
    for (const name of ["Öffnen", "Als geprüft markieren", "Ablehnen", "Nachreichung anfordern"]) {
      expect(screen.getByRole("button", { name: new RegExp(name) })).toBeInTheDocument();
    }
  });

  test("a marked missing document is no longer listed as missing", () => {
    render(
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        documents={[{ ...NOT_UPLOADED, notRequired: true }]}
        history={[]}
      />,
    );
    expect(screen.queryByText(/Fehlende Dokumente/)).not.toBeInTheDocument();
  });
});
