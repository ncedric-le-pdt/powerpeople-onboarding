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
  test("each side is its own row, labeled Vorseite / Rückseite", () => {
    renderSection([FRONT, BACK]);

    expect(screen.getByRole("row", { name: /Aufenthaltstitel – Vorseite/ })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /Aufenthaltstitel – Rückseite/ })).toBeInTheDocument();
  });

  test("the Arbeitserlaubnis is labeled the same way", () => {
    renderSection([item({ documentId: "w-1", documentType: "work_permit", requirementId: "req-w", side: "front" })]);

    expect(screen.getByRole("row", { name: /Arbeitserlaubnis – Vorseite/ })).toBeInTheDocument();
  });

  test("an older file without a side keeps the plain type label", () => {
    renderSection([item({ documentId: "old", side: null })]);

    const row = screen.getByRole("row", { name: /Aufenthaltstitel/ });
    expect(within(row).queryByText(/Vorseite|Rückseite/)).not.toBeInTheDocument();
  });

  test("other document types never show a side", () => {
    renderSection([item({ documentId: "s", documentType: "school_certificate", requirementId: "req-s", side: null })]);

    expect(screen.queryByText(/Vorseite|Rückseite/)).not.toBeInTheDocument();
  });
});

describe("Office review is per side", () => {
  test("verifying the front calls the action for the front document only; the back stays reviewable", async () => {
    verifyActionMock.mockResolvedValue({ success: true, document: { status: "verified", rejectionReason: null } });
    const user = userEvent.setup();
    renderSection([FRONT, BACK]);

    const front = screen.getByRole("row", { name: /Aufenthaltstitel – Vorseite/ });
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

    expect(within(screen.getByRole("row", { name: /Vorseite/ })).getByText("Geprüft")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /Rückseite/ })).getByText("Abgelehnt")).toBeInTheDocument();
  });
});

describe("Office export state is per side", () => {
  test("front exported, back uncertain: only the back shows the unclear state and offers the recovery", () => {
    renderSection(
      [item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "verified" })],
      { resourceType: "candidate", states: { "doc-front": "exported", "doc-back": "reconciliation_required" } },
    );

    const front = screen.getByRole("row", { name: /Vorseite/ });
    expect(within(front).getByText("Exportiert")).toBeInTheDocument();
    const back = screen.getByRole("row", { name: /Rückseite/ });
    expect(within(back).getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Mit zvoove abgleichen" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Datei fehlt in zvoove" })).toHaveLength(1);
  });
});

describe("Office export — a Vorseite/Rückseite is transferred as ONE PDF, only when both are verified", () => {
  const NOT_EXPORTED: DocumentExportStates = { resourceType: "candidate", states: { "doc-front": "not_exported", "doc-back": "not_exported" } };

  test("both sides verified, not yet transferred: the transfer action is offered and no hold notice shows", () => {
    renderSection([item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "verified" })], NOT_EXPORTED);

    expect(screen.getByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).toBeInTheDocument();
    expect(screen.queryByTestId("pair-hold-notice")).not.toBeInTheDocument();
  });

  test("only the Vorseite is verified: nothing is offered and the reason names the Rückseite", () => {
    renderSection([item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "uploaded" })], NOT_EXPORTED);

    expect(screen.queryByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).not.toBeInTheDocument();
    expect(screen.getByTestId("pair-hold-notice")).toHaveTextContent(
      "Aufenthaltstitel wird erst als ein PDF an zvoove übertragen, wenn Vorseite und Rückseite geprüft sind: Rückseite ist noch nicht geprüft.",
    );
  });

  test("the Rückseite was never uploaded: the reason says it is missing", () => {
    renderSection([item({ ...FRONT, status: "verified" })], { resourceType: "candidate", states: { "doc-front": "not_exported" } });

    expect(screen.queryByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).not.toBeInTheDocument();
    expect(screen.getByTestId("pair-hold-notice")).toHaveTextContent("Rückseite fehlt");
  });

  test("the reason is shown even before the applicant is exported (the full export holds the pair back as well)", () => {
    render(
      <ApplicantExportStateProvider>
        <ApplicantDocumentsSection
          applicantId={APPLICANT_ID}
          history={[]}
          documents={[item({ ...FRONT, status: "verified" })]}
          exportStates={null}
          workflowStatus="export_ready"
        />
      </ApplicantExportStateProvider>,
    );

    expect(screen.getByTestId("pair-hold-notice")).toHaveTextContent("Rückseite fehlt");
  });

  test("an older permit file without a side is transferred on its own, no notice", () => {
    renderSection([item({ documentId: "doc-old", side: null, status: "verified" })], {
      resourceType: "candidate",
      states: { "doc-old": "not_exported" },
    });

    expect(screen.getByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).toBeInTheDocument();
    expect(screen.queryByTestId("pair-hold-notice")).not.toBeInTheDocument();
  });

  test("a combined export is shown on BOTH sides", () => {
    renderSection([item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "verified" })], {
      resourceType: "candidate",
      states: { "doc-front": "exported", "doc-back": "exported" },
    });

    expect(within(screen.getByRole("row", { name: /Vorseite/ })).getByText("Exportiert")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /Rückseite/ })).getByText("Exportiert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).not.toBeInTheDocument();
  });
});

describe("Office document history — per side", () => {
  const history = (documentId: string, side: "front" | "back" | null, filename: string) => ({
    documentId,
    requirementId: "req-ae",
    documentType: "residence_permit",
    status: "superseded" as const,
    originalFilename: filename,
    uploadedAt: "2026-10-10T10:00:00Z",
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    side,
  });

  test("each side shows its own replaced files, labelled Vorseite / Rückseite", () => {
    render(
      <ApplicantExportStateProvider>
        <ApplicantDocumentsSection
          applicantId={APPLICANT_ID}
          documents={[item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "verified" })]}
          history={[history("old-front", "front", "alt-vorne.png"), history("old-back", "back", "alt-hinten.png")]}
        />
      </ApplicantExportStateProvider>,
    );

    const frontHistory = screen.getByText("alt-vorne.png").closest("li")!;
    const backHistory = screen.getByText("alt-hinten.png").closest("li")!;
    expect(frontHistory).toHaveTextContent("Vorseite ·");
    expect(backHistory).toHaveTextContent("Rückseite ·");
    // each is shown exactly once — not repeated under the other side's row
    expect(screen.getAllByText("alt-vorne.png")).toHaveLength(1);
    expect(screen.getAllByText("alt-hinten.png")).toHaveLength(1);
  });

  test("a replaced file without a side is shown unlabeled under the requirement's rows", () => {
    render(
      <ApplicantExportStateProvider>
        <ApplicantDocumentsSection
          applicantId={APPLICANT_ID}
          documents={[item({ documentId: "doc-now", side: null, status: "verified" })]}
          history={[history("old", null, "alt.png")]}
        />
      </ApplicantExportStateProvider>,
    );

    expect(screen.getByText("alt.png").closest("li")).not.toHaveTextContent(/Vorseite|Rückseite/);
  });
});

describe("Office export — a side that was already exported on its own", () => {
  test("only the Vorseite was exported earlier: no transfer button, a clear explanation", () => {
    renderSection([item({ ...FRONT, status: "verified" }), item({ ...BACK, status: "verified" })], {
      resourceType: "candidate",
      states: { "doc-front": "exported", "doc-back": "not_exported" },
    });

    expect(screen.queryByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).not.toBeInTheDocument();
    expect(screen.getByTestId("pair-hold-notice")).toHaveTextContent(
      "Vorseite wurde bereits einzeln an zvoove übertragen. Es wird nicht automatisch als PDF erneut übertragen",
    );
  });
});
