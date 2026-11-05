// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ApplicantExportStateProvider } from "@/components/office/applicant-export-state";
import { LohnDocumentsSection } from "@/components/lohn/lohn-documents-section";
import { describeReceiptStatus, canRetryReceipt } from "@/components/receipt/receipt-status";
import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { LohnReviewProgress } from "@/lib/lohn/review-service";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));

const { retryMock, exportMock, reconcileMock, attestMock } = vi.hoisted(() => ({
  retryMock: vi.fn(),
  exportMock: vi.fn(),
  reconcileMock: vi.fn(),
  attestMock: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  retryReceiptGenerationAction: retryMock,
  reconcileReceiptExportAction: reconcileMock,
  attestReceiptMissingInZvooveAction: attestMock,
  reconcileDocumentExportAction: vi.fn(),
  attestDocumentMissingInZvooveAction: vi.fn(),
  exportApplicantDocumentsToZvooveAction: exportMock,
  verifyDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
}));
vi.mock("@/app/lohn/(dashboard)/applicants/[applicantId]/actions", () => ({
  checkDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
  retryRejectionNotificationAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const FINALIZED: SubmissionReceiptView = {
  state: "finalized",
  receiptId: "r1",
  submittedAt: "2026-10-14T08:30:15.123456Z",
  evidenceLevel: "confirmed",
  formVersion: "2026-10-26-v2",
  generatorVersion: "receipt-pdf/1",
  finalizedAt: "2026-10-14T08:31:00Z",
  byteSize: 700000,
  attemptCount: 1,
  failureCode: null,
  leaseExpired: false,
  exportState: "not_exported",
};
const view = (overrides: Partial<SubmissionReceiptView>): SubmissionReceiptView => ({ ...FINALIZED, finalizedAt: null, byteSize: null, ...overrides });

const UPLOADED_DOC: OfficeApplicantDocumentItem = {
  requirementId: "req-1",
  documentType: "residence_permit",
  isRequired: true,
  documentId: "doc-1",
  status: "uploaded",
  originalFilename: "permit.png",
  uploadedAt: "2026-08-01T14:30:00Z",
  rejectionReason: null,
};

function renderOffice(props: Partial<Parameters<typeof ApplicantDocumentsSection>[0]> = {}) {
  return render(
    <ApplicantExportStateProvider>
      <ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED_DOC]} history={[]} {...props} />
    </ApplicantExportStateProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Office: Einreichungsnachweis in Dokumente", () => {
  test("is the FIRST row of the existing document table, ahead of every uploaded document", () => {
    renderOffice({ receipt: FINALIZED });
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    // rows[0] is the header row
    expect(rows[1]).toHaveAttribute("data-testid", "submission-receipt-row");
    expect(within(rows[1]).getByText("Einreichungsnachweis")).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent("Aufenthaltstitel");
  });

  test("available: status, creation date, and plain Öffnen / Herunterladen links to the authenticated route", () => {
    renderOffice({ receipt: FINALIZED });
    const row = screen.getByTestId("submission-receipt-row");
    expect(within(row).getByTestId("submission-receipt-status")).toHaveTextContent("Verfügbar");
    expect(row).toHaveTextContent("14.10.2026");
    const open = within(row).getByRole("link", { name: "Öffnen" });
    expect(open).toHaveAttribute("href", `/office/applicants/${APPLICANT_ID}/receipt`);
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(within(row).getByRole("link", { name: "Herunterladen" })).toHaveAttribute("href", `/office/applicants/${APPLICANT_ID}/receipt?download=1`);
    expect(within(row).queryByRole("button")).toBeNull();
  });

  test("never exposes storage paths, checksums or file details in the markup", () => {
    const { container } = renderOffice({ receipt: FINALIZED });
    expect(container.innerHTML).not.toMatch(/submission-receipts|sha256|storage|\.pdf/i);
  });

  test("it is not reviewable: no Als geprüft markieren / Ablehnen for it", () => {
    renderOffice({ receipt: FINALIZED });
    const row = screen.getByTestId("submission-receipt-row");
    expect(within(row).queryByRole("button", { name: /geprüft|Ablehnen/ })).toBeNull();
  });

  test("it does not count as a required or missing document", () => {
    renderOffice({ receipt: view({ state: "pending" }), documents: [] });
    expect(screen.queryByText(/Fehlende Dokumente/)).toBeNull();
    expect(screen.queryByText(/Alle erforderlichen Dokumente/)).toBeNull();
  });

  test("with no uploaded document at all the receipt still shows (table instead of the empty hint)", () => {
    renderOffice({ receipt: FINALIZED, documents: [] });
    expect(screen.getByTestId("submission-receipt-row")).toBeInTheDocument();
    expect(screen.queryByText(/noch keine Dokumentanforderungen/)).toBeNull();
  });

  test.each([
    [view({ state: "pending" }), "Wird erstellt", "Jetzt erstellen"],
    [view({ state: "failed", failureCode: "render_failed" }), "Erstellung fehlgeschlagen", "Erneut versuchen"],
    [view({ state: "generating", leaseExpired: true }), "Erstellung unterbrochen", "Erneut versuchen"],
  ])("%j shows %s with the recovery action %s and no PDF links", (receipt, label, action) => {
    renderOffice({ receipt });
    const row = screen.getByTestId("submission-receipt-row");
    expect(within(row).getByTestId("submission-receipt-status")).toHaveTextContent(label);
    expect(within(row).getByRole("button", { name: action })).toBeInTheDocument();
    expect(within(row).queryByRole("link")).toBeNull();
  });

  test("an attempt that is running right now offers no retry", () => {
    renderOffice({ receipt: view({ state: "generating", leaseExpired: false }) });
    const row = screen.getByTestId("submission-receipt-row");
    expect(within(row).getByTestId("submission-receipt-status")).toHaveTextContent("Wird erstellt");
    expect(within(row).queryByRole("button")).toBeNull();
  });

  test("an applicant without evidence (not_available) or a receipt that could not be loaded shows no row", () => {
    const { rerender } = renderOffice({ receipt: view({ state: "not_available" }) });
    expect(screen.queryByTestId("submission-receipt-row")).toBeNull();
    rerender(
      <ApplicantExportStateProvider>
        <ApplicantDocumentsSection applicantId={APPLICANT_ID} documents={[UPLOADED_DOC]} history={[]} receipt={null} />
      </ApplicantExportStateProvider>,
    );
    expect(screen.queryByTestId("submission-receipt-row")).toBeNull();
  });

  test("retry calls the server action for this applicant and refreshes on success", async () => {
    retryMock.mockResolvedValue({ success: true, state: "finalized" });
    renderOffice({ receipt: view({ state: "failed", failureCode: "storage_failed" }) });
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(retryMock).toHaveBeenCalledWith(APPLICANT_ID);
    expect(refreshMock).toHaveBeenCalled();
  });

  test("the committed result is shown immediately, without waiting for a refresh", async () => {
    retryMock.mockResolvedValue({ success: true, state: "finalized" });
    renderOffice({ receipt: view({ state: "pending" }) });
    await userEvent.click(screen.getByRole("button", { name: "Jetzt erstellen" }));
    const row = screen.getByTestId("submission-receipt-row");
    expect(await within(row).findByRole("link", { name: "Öffnen" })).toHaveAttribute("href", `/office/applicants/${APPLICANT_ID}/receipt`);
    expect(within(row).getByTestId("submission-receipt-status")).toHaveTextContent("Verfügbar");
    expect(within(row).queryByRole("button", { name: /erstellen|versuchen/ })).toBeNull();
  });

  test("a failed retry shows the fixed message and does not refresh", async () => {
    retryMock.mockResolvedValue({ success: false, error: "Der Einreichungsnachweis konnte nicht erstellt werden. Bitte versuchen Sie es später erneut." });
    renderOffice({ receipt: view({ state: "failed", failureCode: "storage_failed" }) });
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Der Einreichungsnachweis konnte nicht erstellt werden.");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("the zvoove transfer state is shown next to a finalized receipt", () => {
    renderOffice({ receipt: { ...FINALIZED, exportState: "exported" } });
    expect(screen.getByTestId("submission-receipt-transfer")).toHaveTextContent("zvoove: Exportiert");
    expect(screen.queryByTestId("submission-receipt-transfer")).not.toBeNull();
  });

  test("an uncertain transfer says so", () => {
    renderOffice({ receipt: { ...FINALIZED, exportState: "reconciliation_required" } });
    expect(screen.getByTestId("submission-receipt-transfer")).toHaveTextContent("Abgleich erforderlich");
  });

  test("a not yet transferred receipt is never silent: the transfer line says what stops it", () => {
    renderOffice({ receipt: FINALIZED });
    const line = screen.getByTestId("submission-receipt-transfer");
    expect(line).toHaveAttribute("data-transfer-kind", "blocked");
    expect(line).toHaveTextContent("noch nicht aktiviert");
  });

  test.each([
    ["not_activated", "blocked", "noch nicht aktiviert"],
    ["employee_destination_missing", "blocked", "PE-Ziel nicht eingerichtet"],
    ["unknown_target", "blocked", "keinem zvoove-Datensatz zugeordnet"],
  ] as const)("gate %s -> %s", (receiptGate, kind, text) => {
    renderOffice({ receipt: FINALIZED, receiptGate });
    const line = screen.getByTestId("submission-receipt-transfer");
    expect(line).toHaveAttribute("data-transfer-kind", kind);
    expect(line).toHaveTextContent(text);
  });

  test("open gate, applicant not exported yet: pending, sent with the applicant's export", () => {
    renderOffice({ receipt: FINALIZED, receiptGate: "open", workflowStatus: "export_ready" });
    const line = screen.getByTestId("submission-receipt-transfer");
    expect(line).toHaveAttribute("data-transfer-kind", "pending");
    expect(line).toHaveTextContent("mit der Übertragung des Bewerbers");
  });

  test("open gate, applicant exported: pending, the transfer action sends it", () => {
    renderOffice({ receipt: FINALIZED, receiptGate: "open", workflowStatus: "exported", exportStates: { resourceType: "candidate", states: {} } });
    expect(screen.getByTestId("submission-receipt-transfer")).toHaveTextContent("Neue Dokumente an zvoove übertragen");
  });

  test("a failed transfer is shown as failed and retryable", () => {
    renderOffice({ receipt: { ...FINALIZED, exportState: "failed" }, receiptGate: "open", workflowStatus: "exported" });
    const line = screen.getByTestId("submission-receipt-transfer");
    expect(line).toHaveAttribute("data-transfer-kind", "failed");
    expect(line).toHaveTextContent("fehlgeschlagen");
  });

  test("a receipt that is not generated yet shows no transfer line (its own status explains it)", () => {
    renderOffice({ receipt: view({ state: "pending" }) });
    expect(screen.queryByTestId("submission-receipt-transfer")).toBeNull();
  });
});

describe("Office: the existing document export also offers the receipt, only when enabled", () => {
  const BUTTON = "Neue Dokumente an zvoove übertragen";

  test("no transfer button for a receipt alone while its export is not enabled", () => {
    renderOffice({ receipt: FINALIZED, documents: [], workflowStatus: "exported", exportStates: { resourceType: "candidate", states: {} } });
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  test("the button appears for a transferable receipt of an exported applicant", () => {
    renderOffice({
      receipt: FINALIZED,
      receiptTransferable: true,
      documents: [],
      workflowStatus: "exported",
      exportStates: { resourceType: "candidate", states: {} },
    });
    expect(screen.getByRole("button", { name: BUTTON })).toBeInTheDocument();
  });

  test("never for an applicant that is not exported yet", () => {
    renderOffice({ receipt: FINALIZED, receiptTransferable: true, documents: [], workflowStatus: "new", exportStates: { resourceType: "candidate", states: {} } });
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  test("the receipt row turns to Exportiert right after a successful transfer, without a refresh", async () => {
    exportMock.mockResolvedValue({ success: true, code: "documents_exported", nextAction: "none", documentStates: [] });
    renderOffice({
      receipt: FINALIZED,
      receiptTransferable: true,
      receiptGate: "open",
      documents: [],
      workflowStatus: "exported",
      exportStates: { resourceType: "candidate", states: {} },
    });
    expect(screen.getByTestId("submission-receipt-transfer")).toHaveAttribute("data-transfer-kind", "pending");
    await userEvent.click(screen.getByRole("button", { name: BUTTON }));
    await screen.findByText("Die Dokumente wurden an zvoove übertragen.");
    expect(screen.getByTestId("submission-receipt-transfer")).toHaveAttribute("data-transfer-kind", "exported");
  });

  test("the button goes away after a successful transfer", async () => {
    exportMock.mockResolvedValue({ success: true, code: "documents_exported", nextAction: "none", documentStates: [] });
    renderOffice({
      receipt: FINALIZED,
      receiptTransferable: true,
      documents: [],
      workflowStatus: "exported",
      exportStates: { resourceType: "candidate", states: {} },
    });
    await userEvent.click(screen.getByRole("button", { name: BUTTON }));
    expect(await screen.findByText("Die Dokumente wurden an zvoove übertragen.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });
});

describe("Office: an uncertain transfer of the receipt", () => {
  const uncertain = { ...FINALIZED, exportState: "reconciliation_required" as const };
  const available = { workflowStatus: "exported" as const, exportStates: { resourceType: "candidate" as const, states: {} } };

  test("explains it and offers the same two recoveries as for documents", () => {
    renderOffice({ receipt: uncertain, ...available });
    const recovery = screen.getByTestId("submission-receipt-recovery");
    expect(recovery).toHaveTextContent("Die Übertragung des Einreichungsnachweises an zvoove ist unklar");
    expect(within(recovery).getByRole("button", { name: "Mit zvoove abgleichen" })).toBeInTheDocument();
    expect(within(recovery).getByRole("button", { name: "Datei fehlt in zvoove" })).toBeInTheDocument();
  });

  test("without the backend preconditions only the explanation is shown", () => {
    renderOffice({ receipt: uncertain, workflowStatus: "new", exportStates: null });
    const recovery = screen.getByTestId("submission-receipt-recovery");
    expect(recovery).toHaveTextContent("unklar");
    expect(within(recovery).queryByRole("button")).toBeNull();
  });

  test("no recovery row unless the transfer is uncertain", () => {
    renderOffice({ receipt: { ...FINALIZED, exportState: "exported" }, ...available });
    expect(screen.queryByTestId("submission-receipt-recovery")).toBeNull();
  });

  test("the search runs the RECEIPT action for this applicant with the mandatory reason", async () => {
    reconcileMock.mockResolvedValue({ success: false, code: "no_match_found" });
    renderOffice({ receipt: uncertain, ...available });
    await userEvent.click(screen.getByRole("button", { name: "Mit zvoove abgleichen" }));
    await userEvent.type(screen.getByLabelText(/Begründung/), "Kollegin prüft in zvoove");
    await userEvent.click(screen.getByRole("button", { name: "Abgleich starten" }));
    expect(reconcileMock).toHaveBeenCalledWith(APPLICANT_ID, "Kollegin prüft in zvoove");
    expect(await screen.findByText(/keine identische Datei gefunden/)).toBeInTheDocument();
  });

  test("the attestation needs the explicit confirmation and calls the receipt action", async () => {
    attestMock.mockResolvedValue({ success: true, code: "released", documentState: { documentId: "r1", state: "failed" } });
    renderOffice({ receipt: uncertain, ...available });
    await userEvent.click(screen.getByRole("button", { name: "Datei fehlt in zvoove" }));
    await userEvent.type(screen.getByLabelText(/Begründung/), "In zvoove nachgesehen, nichts da");
    expect(screen.getByRole("button", { name: "Bestätigung speichern" })).toBeDisabled();
    await userEvent.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    await userEvent.click(screen.getByRole("button", { name: "Bestätigung speichern" }));
    expect(attestMock).toHaveBeenCalledWith(APPLICANT_ID, "In zvoove nachgesehen, nichts da", true);
  });
});

const PROGRESS: LohnReviewProgress = {
  total: 0, accepted: 0, grandfathered: 0, unchecked: 0, lohnRejectedOpen: 0, canComplete: true, blockingReason: null,
} as LohnReviewProgress;

describe("Lohn: Einreichungsnachweis in Dokumente", () => {
  test("is listed first, read-only, with Öffnen and Herunterladen to the Lohn route", () => {
    render(<LohnDocumentsSection applicantId="a1" documents={[]} progress={PROGRESS} receipt={FINALIZED} />);
    const card = screen.getByTestId("lohn-submission-receipt");
    expect(within(card).getByText("Einreichungsnachweis")).toBeInTheDocument();
    expect(within(card).getByTestId("lohn-submission-receipt-status")).toHaveTextContent("Verfügbar");
    expect(within(card).getByRole("link", { name: "Öffnen" })).toHaveAttribute("href", "/lohn/applicants/a1/receipt");
    expect(within(card).getByRole("link", { name: "Herunterladen" })).toHaveAttribute("href", "/lohn/applicants/a1/receipt?download=1");
    // Lohn can neither decide on it nor change it.
    expect(within(card).queryByRole("button")).toBeNull();
    expect(screen.queryByText("Keine Dokumente zur Prüfung.")).toBeInTheDocument(); // the review progress is about uploads only
  });

  test("a receipt that is not ready has no links and no actions", () => {
    render(<LohnDocumentsSection applicantId="a1" documents={[]} progress={PROGRESS} receipt={view({ state: "pending" })} />);
    const card = screen.getByTestId("lohn-submission-receipt");
    expect(within(card).queryByRole("link")).toBeNull();
    expect(within(card).queryByRole("button")).toBeNull();
    expect(card).toHaveTextContent("Wird erstellt");
  });

  test("no receipt row without a receipt", () => {
    render(<LohnDocumentsSection applicantId="a1" documents={[]} progress={PROGRESS} receipt={null} />);
    expect(screen.queryByTestId("lohn-submission-receipt")).toBeNull();
    render(<LohnDocumentsSection applicantId="a1" documents={[]} progress={PROGRESS} receipt={view({ state: "not_available" })} />);
    expect(screen.queryByTestId("lohn-submission-receipt")).toBeNull();
  });
});

describe("receipt status presentation", () => {
  test("every state has a German label and the retry rule matches", () => {
    expect(describeReceiptStatus(FINALIZED).label).toBe("Verfügbar");
    expect(describeReceiptStatus(view({ state: "failed" })).label).toBe("Erstellung fehlgeschlagen");
    expect(describeReceiptStatus(view({ state: "pending" })).label).toBe("Wird erstellt");
    expect(describeReceiptStatus(view({ state: "not_available" })).label).toBe("Nicht verfügbar");
    expect(canRetryReceipt(FINALIZED)).toBe(false);
    expect(canRetryReceipt(view({ state: "not_available" }))).toBe(false);
    expect(canRetryReceipt(view({ state: "generating", leaseExpired: false }))).toBe(false);
    expect(canRetryReceipt(view({ state: "generating", leaseExpired: true }))).toBe(true);
    expect(canRetryReceipt(view({ state: "failed" }))).toBe(true);
    expect(canRetryReceipt(view({ state: "pending" }))).toBe(true);
  });

  test("the status of a failed receipt says the submission itself is unaffected", () => {
    expect(describeReceiptStatus(view({ state: "failed" })).detail).toContain("Die Einreichung ist davon nicht betroffen");
  });
});
