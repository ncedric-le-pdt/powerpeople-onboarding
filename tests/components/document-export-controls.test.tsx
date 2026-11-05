// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ApplicantExportStateProvider } from "@/components/office/applicant-export-state";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { DocumentExportStates } from "@/lib/office/document-export-state";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { OfficeZvooveDocumentExportResult } from "@/lib/office/zvoove-export-service";

// router.refresh() does nothing here on purpose: every result must be
// visible from the action result alone.
const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const { exportDocumentsActionMock, verifyDocumentActionMock } = vi.hoisted(() => ({
  exportDocumentsActionMock: vi.fn(),
  verifyDocumentActionMock: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  exportApplicantDocumentsToZvooveAction: exportDocumentsActionMock,
  verifyDocumentAction: verifyDocumentActionMock,
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";
const BUTTON = "Neue Dokumente an zvoove übertragen";

function documentItem(overrides: Partial<OfficeApplicantDocumentItem> & { documentId: string | null }): OfficeApplicantDocumentItem {
  return {
    requirementId: `req-${overrides.documentId ?? "none"}`,
    documentType: "infection_protection_instruction",
    isRequired: true,
    status: "verified",
    originalFilename: "file.pdf",
    uploadedAt: "2026-09-01T10:00:00Z",
    rejectionReason: null,
    ...overrides,
  };
}

const GB_VERIFIED = documentItem({ documentId: "doc-gb", documentType: "infection_protection_instruction", status: "verified" });
const AE_VERIFIED = documentItem({ documentId: "doc-ae", documentType: "residence_permit", status: "verified", isRequired: false });
const IS_REJECTED = documentItem({ documentId: "doc-is", documentType: "university_enrollment_certificate", status: "rejected", rejectionReason: "unleserlich" });
const SCHOOL_UPLOADED = documentItem({ documentId: "doc-school", documentType: "school_certificate", status: "uploaded", isRequired: false });
const MISSING = documentItem({ documentId: null, documentType: "work_permit", status: null, isRequired: false, uploadedAt: null });

function states(map: DocumentExportStates["states"], resourceType: DocumentExportStates["resourceType"] = "candidate"): DocumentExportStates {
  return { resourceType, states: map };
}

function renderSection(props: {
  documents: OfficeApplicantDocumentItem[];
  exportStates: DocumentExportStates | null;
  workflowStatus: OfficeWorkflowStatus | null;
}) {
  return render(
    <ApplicantExportStateProvider>
      <ApplicantDocumentsSection applicantId={APPLICANT_ID} history={[]} {...props} />
    </ApplicantExportStateProvider>,
  );
}

function rowFor(label: string): HTMLElement {
  return screen.getByRole("row", { name: new RegExp(label) });
}

function result(partial: Partial<OfficeZvooveDocumentExportResult> & { code: OfficeZvooveDocumentExportResult["code"] }): OfficeZvooveDocumentExportResult {
  return { success: true, nextAction: "none", ...partial };
}

beforeEach(() => {
  refreshMock.mockReset();
  exportDocumentsActionMock.mockReset();
  verifyDocumentActionMock.mockReset();
});

describe("Status column — Geprüft becomes Exportiert (one status, review data untouched)", () => {
  test("verified + exported reads Exportiert instead of Geprüft; verified without evidence still reads Geprüft", () => {
    renderSection({
      documents: [GB_VERIFIED, AE_VERIFIED],
      exportStates: states({ "doc-gb": "exported", "doc-ae": "not_exported" }),
      workflowStatus: "exported",
    });

    const gb = rowFor("Infektionsschutz");
    expect(within(gb).getByText("Exportiert")).toBeInTheDocument();
    expect(within(gb).queryByText("Geprüft")).not.toBeInTheDocument();

    const ae = rowFor("Aufenthaltstitel");
    expect(within(ae).getByText("Geprüft")).toBeInTheDocument();
    expect(within(ae).queryByText("Exportiert")).not.toBeInTheDocument();
  });

  test("there is no separate Zvoove column and never two primary badges", () => {
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "exported" }), workflowStatus: "exported" });

    expect(screen.queryByRole("columnheader", { name: "Zvoove" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("columnheader")).toHaveLength(5);
  });

  test("a clean failure reads Übertragung fehlgeschlagen and stays retryable", () => {
    renderSection({ documents: [AE_VERIFIED], exportStates: states({ "doc-ae": "failed" }), workflowStatus: "exported" });

    expect(within(rowFor("Aufenthaltstitel")).getByText("Übertragung fehlgeschlagen")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  test("reconciliation_required reads Zvoove-Übertragung unklar – Abgleich erforderlich", () => {
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "reconciliation_required" }), workflowStatus: "exported" });

    expect(within(rowFor("Infektionsschutz")).getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeInTheDocument();
  });

  test("rejected, unreviewed and missing documents keep their existing review label", () => {
    renderSection({
      documents: [IS_REJECTED, SCHOOL_UPLOADED, MISSING],
      exportStates: states({ "doc-is": "not_exported", "doc-school": "not_exported" }),
      workflowStatus: "exported",
    });

    expect(within(rowFor("Immatrikulation")).getByText("Abgelehnt")).toBeInTheDocument();
    expect(within(rowFor("Schulbescheinigung")).getByText("Hochgeladen")).toBeInTheDocument();
    expect(within(rowFor("Arbeitserlaubnis")).getByText("Nicht hochgeladen")).toBeInTheDocument();
  });

  test("when the export states could not be loaded, the review label is shown and no transfer action is offered", () => {
    renderSection({ documents: [GB_VERIFIED], exportStates: null, workflowStatus: "exported" });

    expect(within(rowFor("Infektionsschutz")).getByText("Geprüft")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
  });
});

describe("Neue Dokumente an zvoove übertragen — visibility", () => {
  test("shown for an exported applicant with a verified, not yet transferred document", () => {
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });
    expect(screen.getByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  test("a clean earlier failure is offered again", () => {
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "failed" }), workflowStatus: "exported" });
    expect(screen.getByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  test.each(["new", "missing_info_requested", "supplied", "export_ready", null] as const)("never shown for workflow %s", (workflowStatus) => {
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus });
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
  });

  test("not shown when nothing is transferable: all exported, reconciliation pending, or only rejected / unreviewed / missing documents", () => {
    renderSection({
      documents: [GB_VERIFIED, AE_VERIFIED, IS_REJECTED, SCHOOL_UPLOADED, MISSING],
      exportStates: states({ "doc-gb": "exported", "doc-ae": "reconciliation_required", "doc-is": "not_exported", "doc-school": "not_exported" }),
      workflowStatus: "exported",
    });
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
  });

  test("one single action — there are no per-document transfer buttons", () => {
    renderSection({
      documents: [GB_VERIFIED, AE_VERIFIED],
      exportStates: states({ "doc-gb": "not_exported", "doc-ae": "not_exported" }),
      workflowStatus: "exported",
    });
    expect(screen.getAllByRole("button", { name: /an zvoove übertragen/i })).toHaveLength(1);
  });

  test("a document verified in this session makes the action appear without any refresh", async () => {
    const user = userEvent.setup();
    verifyDocumentActionMock.mockResolvedValue({ success: true, document: { status: "verified", rejectionReason: null } });
    renderSection({
      documents: [SCHOOL_UPLOADED],
      exportStates: states({ "doc-school": "not_exported" }),
      workflowStatus: "exported",
    });
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));

    expect(await screen.findByRole("button", { name: BUTTON })).toBeInTheDocument();
    expect(within(rowFor("Schulbescheinigung")).getByText("Geprüft")).toBeInTheDocument();
  });
});

describe("Neue Dokumente an zvoove übertragen — result handling (never dependent on router.refresh)", () => {
  test("success: transferred documents become Exportiert, the button goes away, the message stays", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue(
      result({ code: "documents_exported", documentStates: [{ documentId: "doc-gb", state: "exported" }, { documentId: "doc-ae", state: "exported" }] }),
    );
    renderSection({
      documents: [GB_VERIFIED, AE_VERIFIED],
      exportStates: states({ "doc-gb": "not_exported", "doc-ae": "failed" }),
      workflowStatus: "exported",
    });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(exportDocumentsActionMock).toHaveBeenCalledTimes(1);
    expect(exportDocumentsActionMock).toHaveBeenCalledWith(APPLICANT_ID);
    expect(await screen.findByText("Die Dokumente wurden an zvoove übertragen.")).toBeInTheDocument();
    expect(within(rowFor("Infektionsschutz")).getByText("Exportiert")).toBeInTheDocument();
    expect(within(rowFor("Aufenthaltstitel")).getByText("Exportiert")).toBeInTheDocument();
    expect(within(rowFor("Infektionsschutz")).queryByText("Geprüft")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("partial: exported and failed documents each show their own state; the button stays for the retryable one", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue(
      result({
        success: false,
        code: "documents_need_attention",
        nextAction: "manual_review",
        documentStates: [{ documentId: "doc-gb", state: "exported" }, { documentId: "doc-ae", state: "failed" }],
      }),
    );
    renderSection({
      documents: [GB_VERIFIED, AE_VERIFIED],
      exportStates: states({ "doc-gb": "not_exported", "doc-ae": "not_exported" }),
      workflowStatus: "exported",
    });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Nicht alle Dokumente konnten übertragen werden");
    expect(within(rowFor("Infektionsschutz")).getByText("Exportiert")).toBeInTheDocument();
    expect(within(rowFor("Aufenthaltstitel")).getByText("Übertragung fehlgeschlagen")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: BUTTON })).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("reconciliation_required shows Zvoove-Übertragung unklar – Abgleich erforderlich and is not offered again", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue(
      result({
        success: false,
        code: "documents_need_attention",
        nextAction: "manual_review",
        documentStates: [{ documentId: "doc-gb", state: "reconciliation_required" }],
      }),
    );
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByRole("alert")).toHaveTextContent("nicht automatisch erneut gesendet");
    expect(within(rowFor("Infektionsschutz")).getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).not.toBeInTheDocument();
  });

  test("nothing new to send is a calm info message, not an error", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue(result({ code: "no_documents_to_export", documentStates: [] }));
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByText("Es gibt keine neuen Dokumente zur Übertragung.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test.each<[OfficeZvooveDocumentExportResult["code"], string]>([
    ["not_authorized", "Diese Aktion ist nicht verfügbar"],
    ["invalid_request", "Ungültige Bewerber-ID"],
    ["concurrent_export", "Ein anderer Übertragungsvorgang läuft bereits"],
    ["export_unavailable", "Die Übertragung ist derzeit nicht möglich"],
    ["not_exported", "noch nicht an zvoove übertragen"],
    ["identity_reconciliation_required", "nicht eindeutig bestätigt"],
    ["unexpected_error", "unerwarteter Fehler"],
  ])("code %s shows its own fixed message and leaves every state untouched", async (code, expected) => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue({ success: false, code, nextAction: "manual_review" });
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByText(new RegExp(expected))).toBeInTheDocument();
    expect(within(rowFor("Infektionsschutz")).getByText("Geprüft")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  test("a finalization_uncertain warning is shown as such, but the document states from the result are still applied", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue(
      result({ code: "documents_exported", warning: "finalization_uncertain", documentStates: [{ documentId: "doc-gb", state: "exported" }] }),
    );
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByText(/möglicherweise abgeschlossen/)).toBeInTheDocument();
    expect(within(rowFor("Infektionsschutz")).getByText("Exportiert")).toBeInTheDocument();
  });

  test("an identity failure names the step and the next action, without internals", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue({ success: false, code: "response_incompatible", nextAction: "manual_review", failedStage: "identity" });
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Antwortformat von zvoove war nicht kompatibel");
    expect(alert).toHaveTextContent("Betroffener Schritt: Prüfung der zvoove-Identität.");
    expect(alert).toHaveTextContent("Administrator");
  });

  test("unreachable zvoove during identity check asks to retry later", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue({ success: false, code: "identity_unverified", nextAction: "retry_later", failedStage: "identity" });
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Identität konnte nicht geprüft werden");
    expect(screen.getByRole("alert")).toHaveTextContent("in einigen Minuten erneut");
  });

  test("documents needing attention list each document with its safe reason", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockResolvedValue({
      success: false,
      code: "documents_need_attention",
      nextAction: "manual_review",
      failedStage: "documents",
      issues: [
        { documentType: "infection_protection_instruction", outcome: "failed", reason: "too_large", stage: "precheck" },
        { documentType: "residence_permit", outcome: "reconciliation_required", reason: "uncertain", stage: "file_upload" },
      ],
    });
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    const details = await screen.findByTestId("export-issue-details");
    expect(details).toHaveTextContent("Infektionsschutz");
    expect(details).toHaveTextContent("10 MB");
    expect(details).toHaveTextContent("abgeglichen");
  });

  test("an action that throws does not claim failure or ask for a blind retry", async () => {
    const user = userEvent.setup();
    exportDocumentsActionMock.mockRejectedValue(new Error("network"));
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Ob Dokumente übertragen wurden, ist unklar");
    expect(within(rowFor("Infektionsschutz")).getByText("Geprüft")).toBeInTheDocument();
  });

  test("the button is disabled while a request is in flight, so a double click sends one request", async () => {
    const user = userEvent.setup();
    let resolve!: (value: OfficeZvooveDocumentExportResult) => void;
    exportDocumentsActionMock.mockReturnValue(new Promise((r) => (resolve = r)));
    renderSection({ documents: [GB_VERIFIED], exportStates: states({ "doc-gb": "not_exported" }), workflowStatus: "exported" });

    await user.click(screen.getByRole("button", { name: BUTTON }));
    const busy = screen.getByRole("button", { name: /Wird an zvoove übertragen/ });
    expect(busy).toBeDisabled();
    await user.click(busy);
    expect(exportDocumentsActionMock).toHaveBeenCalledTimes(1);

    resolve(result({ code: "documents_exported", documentStates: [{ documentId: "doc-gb", state: "exported" }] }));
    expect(await screen.findByText("Die Dokumente wurden an zvoove übertragen.")).toBeInTheDocument();
  });
});
