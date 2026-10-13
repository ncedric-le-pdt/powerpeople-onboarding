// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ApplicantExportStateProvider } from "@/components/office/applicant-export-state";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { DocumentExportStates } from "@/lib/office/document-export-state";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const { verifyActionMock } = vi.hoisted(() => ({ verifyActionMock: vi.fn() }));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  verifyDocumentAction: verifyActionMock,
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
  exportApplicantDocumentsToZvooveAction: vi.fn(),
  reconcileDocumentExportAction: vi.fn(),
  attestDocumentMissingInZvooveAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

function item(overrides: Partial<OfficeApplicantDocumentItem> & { documentId: string | null }): OfficeApplicantDocumentItem {
  return {
    requirementId: "req-ae",
    documentType: "residence_permit",
    isRequired: false,
    status: "uploaded",
    originalFilename: "scan.pdf",
    uploadedAt: "2026-10-12T12:22:25Z",
    rejectionReason: null,
    side: null,
    ...overrides,
  };
}

const FRONT = item({ documentId: "doc-front", side: "front" });
const BACK = item({ documentId: "doc-back", side: "back", uploadedAt: "2026-10-12T12:23:00Z" });

function renderSection(documents: OfficeApplicantDocumentItem[], exportStates: DocumentExportStates | null = null) {
  return render(
    <ApplicantExportStateProvider>
      <ApplicantDocumentsSection applicantId={APPLICANT_ID} history={[]} documents={documents} exportStates={exportStates} workflowStatus="exported" />
    </ApplicantExportStateProvider>,
  );
}

beforeEach(() => {
  verifyActionMock.mockReset();
  refreshMock.mockReset();
});

describe("Office documents — front/back labels", () => {
  test("each side is its own row, labeled Vorderseite / Rückseite", () => {
    renderSection([FRONT, BACK]);

    expect(screen.getByRole("row", { name: /Aufenthaltstitel – Vorderseite/ })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /Aufenthaltstitel – Rückseite/ })).toBeInTheDocument();
  });

  test("the Arbeitserlaubnis is labeled the same way", () => {
    renderSection([item({ documentId: "w-1", documentType: "work_permit", requirementId: "req-w", side: "front" })]);

    expect(screen.getByRole("row", { name: /Arbeitserlaubnis – Vorderseite/ })).toBeInTheDocument();
  });

  test("an older file without a side keeps the plain type label", () => {
    renderSection([item({ documentId: "old", side: null })]);

    const row = screen.getByRole("row", { name: /Aufenthaltstitel/ });
    expect(within(row).queryByText(/Vorderseite|Rückseite/)).not.toBeInTheDocument();
  });

  test("other document types never show a side", () => {
    renderSection([item({ documentId: "s", documentType: "school_certificate", requirementId: "req-s", side: null })]);

    expect(screen.queryByText(/Vorderseite|Rückseite/)).not.toBeInTheDocument();
  });
});

describe("Office review is per side", () => {
  test("verifying the front calls the action for the front document only; the back stays reviewable", async () => {
    verifyActionMock.mockResolvedValue({ success: true, document: { status: "verified", rejectionReason: null } });
    const user = userEvent.setup();
    renderSection([FRONT, BACK]);

    const front = screen.getByRole("row", { name: /Aufenthaltstitel – Vorderseite/ });
    await user.click(within(front).getByRole("button", { name: "Als geprüft markieren" }));

    await waitFor(() => expect(verifyActionMock).toHaveBeenCalledWith(APPLICANT_ID, "doc-front"));
    expect(verifyActionMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(front).getByText("Geprüft")).toBeInTheDocument());
    const back = screen.getByRole("row", { name: /Aufenthaltstitel – Rückseite/ });
    expect(within(back).getByRole("button", { name: "Als geprüft markieren" })).toBeInTheDocument();
    expect(within(back).getByText("Hochgeladen")).toBeInTheDocument();
  });

  test("one side can be rejected while the other is verified", () => {
    renderSection([
      item({ documentId: "doc-front", side: "front", status: "verified" }),
      item({ documentId: "doc-back", side: "back", status: "rejected", rejectionReason: "unleserlich" }),
    ]);

    expect(within(screen.getByRole("row", { name: /Vorderseite/ })).getByText("Geprüft")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /Rückseite/ })).getByText("Abgelehnt")).toBeInTheDocument();
  });
});

describe("Office export state is per side", () => {
  test("front exported, back uncertain: only the back shows the unclear state and offers the recovery", () => {
    renderSection(
      [item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "verified" })],
      { resourceType: "candidate", states: { "doc-front": "exported", "doc-back": "reconciliation_required" } },
    );

    const front = screen.getByRole("row", { name: /Vorderseite/ });
    expect(within(front).getByText("Exportiert")).toBeInTheDocument();
    const back = screen.getByRole("row", { name: /Rückseite/ });
    expect(within(back).getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Mit zvoove abgleichen" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Datei fehlt in zvoove" })).toHaveLength(1);
  });
});
