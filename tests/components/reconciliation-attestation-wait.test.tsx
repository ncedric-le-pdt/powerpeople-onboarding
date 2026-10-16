// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ApplicantExportStateProvider } from "@/components/office/applicant-export-state";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { UncertainTransferTimes } from "@/lib/office/attestation-window";
import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";
import type { OfficeDocumentReconciliationResult } from "@/lib/office/zvoove-export-service";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));

const mocks = vi.hoisted(() => ({
  reconcileDoc: vi.fn(),
  attestDoc: vi.fn(),
  reconcileReceipt: vi.fn(),
  attestReceipt: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  reconcileDocumentExportAction: mocks.reconcileDoc,
  attestDocumentMissingInZvooveAction: mocks.attestDoc,
  reconcileReceiptExportAction: mocks.reconcileReceipt,
  attestReceiptMissingInZvooveAction: mocks.attestReceipt,
  exportApplicantDocumentsToZvooveAction: vi.fn(),
  retryReceiptGenerationAction: vi.fn(),
  verifyDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";
const RECONCILE = "Mit zvoove abgleichen";
const ATTEST = "Datei fehlt in zvoove";
const TEN_MIN = 10 * 60 * 1000;

const SINCE = new Date("2026-10-16T10:00:00.000Z");
const at = (offsetMs: number) => new Date(SINCE.getTime() + offsetMs).toISOString();

const DOCUMENT: OfficeApplicantDocumentItem = {
  requirementId: "req-ae",
  documentType: "residence_permit",
  isRequired: true,
  documentId: "doc-ae",
  status: "verified",
  originalFilename: "synthetic.pdf",
  uploadedAt: "2026-10-12T12:22:25Z",
  rejectionReason: null,
};

const RECEIPT: SubmissionReceiptView = {
  state: "finalized",
  receiptId: "receipt-1",
  submittedAt: "2026-10-14T08:30:15Z",
  evidenceLevel: "confirmed",
  formVersion: "2026-10-26-v2",
  generatorVersion: "receipt-pdf/1",
  finalizedAt: "2026-10-14T08:31:00Z",
  byteSize: 700000,
  attemptCount: 1,
  failureCode: null,
  leaseExpired: false,
  exportState: "reconciliation_required",
};

function renderDocument(serverNowOffsetMs: number, extra: Partial<UncertainTransferTimes> = {}) {
  const uncertainTransfers: UncertainTransferTimes = {
    serverNow: at(serverNowOffsetMs),
    documents: { "doc-ae": SINCE.toISOString() },
    receipt: null,
    ...extra,
  };
  return render(
    <ApplicantExportStateProvider>
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        history={[]}
        documents={[DOCUMENT]}
        exportStates={{ resourceType: "candidate", states: { "doc-ae": "reconciliation_required" } }}
        workflowStatus="exported"
        uncertainTransfers={uncertainTransfers}
      />
    </ApplicantExportStateProvider>,
  );
}

function renderReceipt(serverNowOffsetMs: number) {
  return render(
    <ApplicantExportStateProvider>
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        history={[]}
        documents={[]}
        receipt={RECEIPT}
        exportStates={{ resourceType: "candidate", states: {} }}
        workflowStatus="exported"
        uncertainTransfers={{ serverNow: at(serverNowOffsetMs), documents: {}, receipt: SINCE.toISOString() }}
      />
    </ApplicantExportStateProvider>,
  );
}

function result(partial: Partial<OfficeDocumentReconciliationResult> & { code: OfficeDocumentReconciliationResult["code"] }): OfficeDocumentReconciliationResult {
  return { success: false, ...partial };
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const attestButton = () => screen.getByRole("button", { name: ATTEST });

async function fillAttest(user: ReturnType<typeof userEvent.setup>) {
  await user.click(attestButton());
  await user.type(screen.getByLabelText(/Begründung/), "Kollegin hat in zvoove nachgesehen");
  await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
  await user.click(screen.getByRole("button", { name: "Bestätigung speichern" }));
}

beforeEach(() => {
  // setTimeout stays real: Testing Library awaits it.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date(SINCE.getTime() + 5 * 60 * 1000));
  Object.values(mocks).forEach((m) => m.mockReset());
  refreshMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("document: waiting period indication", () => {
  test("under 10 minutes: 'Datei fehlt in zvoove' is disabled, explained, with remaining time and exact unlock time", () => {
    vi.setSystemTime(new Date(at(5 * 60 * 1000)));
    renderDocument(5 * 60 * 1000);

    expect(attestButton()).toBeDisabled();
    const wait = screen.getByTestId("reconciliation-wait");
    expect(wait).toHaveTextContent(/Übertragung unklar seit/);
    expect(wait).toHaveTextContent(/frühestens ab/);
    expect(wait).toHaveTextContent("5 Min. 00 Sek. verbleibend");
    expect(wait).toHaveTextContent(/doppelte Datei/);
    expect(attestButton()).toHaveAccessibleDescription(/Noch gesperrt/);
  });

  test("'Mit zvoove abgleichen' stays available during the wait", async () => {
    vi.setSystemTime(new Date(at(60 * 1000)));
    renderDocument(60 * 1000);
    const user = userEvent.setup({ delay: null });

    expect(screen.getByRole("button", { name: RECONCILE })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: RECONCILE }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("one millisecond before the boundary the action is still locked", () => {
    vi.setSystemTime(new Date(at(TEN_MIN - 1)));
    renderDocument(TEN_MIN - 1);
    expect(attestButton()).toBeDisabled();
  });

  test("exactly at 10 minutes the action is enabled", () => {
    vi.setSystemTime(new Date(at(TEN_MIN)));
    renderDocument(TEN_MIN);
    expect(attestButton()).toBeEnabled();
    expect(screen.getByTestId("reconciliation-wait")).toHaveTextContent("Die Wartezeit ist abgelaufen.");
  });

  test("the action enables itself when the waiting period ends, and announces it", async () => {
    vi.setSystemTime(new Date(at(TEN_MIN - 3000)));
    renderDocument(TEN_MIN - 3000);
    expect(attestButton()).toBeDisabled();

    await advance(2000);
    expect(attestButton()).toBeDisabled();
    expect(screen.getByTestId("reconciliation-wait")).toHaveTextContent("1 Sek. verbleibend");

    await advance(1000);
    expect(attestButton()).toBeEnabled();
    expect(within(screen.getByTestId("reconciliation-wait")).getByRole("status")).toHaveTextContent(/jetzt verfügbar/);
  });

  test("a wrong browser clock does not matter: the server time of the page is the reference", () => {
    // The browser believes it is years later, the server says 5 minutes after the upload.
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    renderDocument(5 * 60 * 1000);
    expect(attestButton()).toBeDisabled();
    expect(screen.getByTestId("reconciliation-wait")).toHaveTextContent("5 Min. 00 Sek. verbleibend");
  });

  test("without a timestamp the UI does not gate (the database decides)", () => {
    renderDocument(0, { documents: {} });
    expect(attestButton()).toBeEnabled();
    expect(screen.queryByTestId("reconciliation-wait")).toBeNull();
  });
});

describe("document: refusals stay visible in the dialog", () => {
  test("a server-side too_recent (browser clock ahead) keeps the dialog open with the message and re-locks the action briefly", async () => {
    // The page believes the wait is over, the database disagrees.
    vi.setSystemTime(new Date(at(TEN_MIN + 1000)));
    renderDocument(TEN_MIN + 1000);
    mocks.attestDoc.mockResolvedValue(result({ code: "too_recent" }));
    const user = userEvent.setup({ delay: null });

    await fillAttest(user);

    expect(mocks.attestDoc).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("reconciliation-dialog-notice")).toHaveTextContent(/noch zu neu/);
    expect(within(dialog).getByRole("status")).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Abbrechen" }));
    // The refusal is kept on the row, and the action waits out a short hold before it can be used again.
    expect(screen.getByText(/noch zu neu/)).toBeInTheDocument();
    expect(attestButton()).toBeDisabled();
    await advance(31_000);
    expect(attestButton()).toBeEnabled();
  });

  test.each([
    ["not_releasable", /bereits eine Datei erfasst/, "alert"],
    ["unclear", /nicht eindeutig/, "alert"],
    ["concurrent_export", /läuft bereits/, "status"],
    ["not_reconcilable", /wartet nicht mehr/, "status"],
  ] as const)("%s is shown inside the open dialog and nothing changes", async (code, text, role) => {
    vi.setSystemTime(new Date(at(TEN_MIN)));
    renderDocument(TEN_MIN);
    mocks.attestDoc.mockResolvedValue(result({ code }));
    const user = userEvent.setup({ delay: null });

    await fillAttest(user);

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole(role)).toHaveTextContent(text);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeInTheDocument();
  });

  test("a thrown action is shown in the dialog, which stays open", async () => {
    vi.setSystemTime(new Date(at(TEN_MIN)));
    renderDocument(TEN_MIN);
    mocks.attestDoc.mockRejectedValue(new Error("network"));
    const user = userEvent.setup({ delay: null });

    await fillAttest(user);

    expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent(/unerwarteter Fehler/);
  });

  test("a search that finds nothing keeps the explanation in the dialog and on the row after closing", async () => {
    renderDocument(0);
    mocks.reconcileDoc.mockResolvedValue(result({ code: "no_match_found" }));
    const user = userEvent.setup({ delay: null });

    await user.click(screen.getByRole("button", { name: RECONCILE }));
    await user.type(screen.getByLabelText(/Begründung/), "Erneuter Versuch");
    await user.click(screen.getByRole("button", { name: "Abgleich starten" }));

    expect(within(screen.getByRole("dialog")).getByRole("status")).toHaveTextContent(/kein Beweis, dass sie fehlt/);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Abbrechen" }));
    expect(screen.getByText(/kein Beweis, dass sie fehlt/)).toBeInTheDocument();
  });

  test("success closes the dialog, reports the new state and refreshes", async () => {
    vi.setSystemTime(new Date(at(TEN_MIN)));
    renderDocument(TEN_MIN);
    mocks.attestDoc.mockResolvedValue(result({ success: true, code: "released", documentState: { documentId: "doc-ae", state: "failed" } }));
    const user = userEvent.setup({ delay: null });

    await fillAttest(user);

    expect(mocks.attestDoc).toHaveBeenCalledWith(APPLICANT_ID, "doc-ae", "Kollegin hat in zvoove nachgesehen", true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Übertragung fehlgeschlagen")).toBeInTheDocument();
    expect(screen.getByText(/Ihre Bestätigung wurde gespeichert/)).toBeInTheDocument();
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });
});

describe("safety: the confirmation requirements are unchanged and nothing is resent", () => {
  test("the attestation still needs the confirmation and a reason of at least 5 characters", async () => {
    vi.setSystemTime(new Date(at(TEN_MIN)));
    renderDocument(TEN_MIN);
    const user = userEvent.setup({ delay: null });

    await user.click(attestButton());
    const submit = screen.getByRole("button", { name: "Bestätigung speichern" });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText(/Begründung/), "abcd");
    await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText(/Begründung/), "e");
    expect(submit).toBeEnabled();
    expect(screen.getByLabelText(/Begründung/)).toHaveAttribute("maxlength", "800");
  });

  test("a locked attestation cannot be submitted through the UI at all", async () => {
    vi.setSystemTime(new Date(at(60_000)));
    renderDocument(60_000);
    const user = userEvent.setup({ delay: null });

    await user.click(attestButton());

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.attestDoc).not.toHaveBeenCalled();
    expect(mocks.reconcileDoc).not.toHaveBeenCalled();
  });

  test("no resend control appears for an uncertain document", () => {
    renderDocument(0);
    expect(screen.queryByRole("button", { name: /übertragen/ })).toBeNull();
  });
});

describe("receipt: the same behavior", () => {
  test("locked under 10 minutes with timestamp and remaining time; search stays available", () => {
    vi.setSystemTime(new Date(at(2 * 60 * 1000)));
    renderReceipt(2 * 60 * 1000);

    const recovery = screen.getByTestId("submission-receipt-recovery");
    expect(within(recovery).getByRole("button", { name: ATTEST })).toBeDisabled();
    expect(within(recovery).getByRole("button", { name: RECONCILE })).toBeEnabled();
    expect(within(recovery).getByTestId("reconciliation-wait")).toHaveTextContent("8 Min. 00 Sek. verbleibend");
  });

  test("enables itself at the boundary", async () => {
    vi.setSystemTime(new Date(at(TEN_MIN - 1000)));
    renderReceipt(TEN_MIN - 1000);
    const recovery = screen.getByTestId("submission-receipt-recovery");
    expect(within(recovery).getByRole("button", { name: ATTEST })).toBeDisabled();

    await advance(1000);
    expect(within(recovery).getByRole("button", { name: ATTEST })).toBeEnabled();
  });

  test("a server-side too_recent stays in the dialog; success closes it", async () => {
    vi.setSystemTime(new Date(at(TEN_MIN)));
    renderReceipt(TEN_MIN);
    const user = userEvent.setup({ delay: null });
    mocks.attestReceipt.mockResolvedValueOnce(result({ code: "too_recent" }));

    await fillAttest(user);
    expect(mocks.attestReceipt).toHaveBeenCalledWith(APPLICANT_ID, "Kollegin hat in zvoove nachgesehen", true);
    expect(within(screen.getByRole("dialog")).getByTestId("reconciliation-dialog-notice")).toHaveTextContent(/noch zu neu/);

    await advance(31_000);
    mocks.attestReceipt.mockResolvedValueOnce(
      result({ success: true, code: "released", documentState: { documentId: "receipt-1", state: "failed" } }),
    );
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Bestätigung speichern" }));
    await advance(0);
    expect(mocks.attestReceipt).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });
});
