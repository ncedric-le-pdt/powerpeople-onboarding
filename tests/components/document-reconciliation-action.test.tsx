// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ApplicantExportStateProvider } from "@/components/office/applicant-export-state";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { DocumentExportStates } from "@/lib/office/document-export-state";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { OfficeDocumentReconciliationResult } from "@/lib/office/zvoove-export-service";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const { reconcileActionMock, attestActionMock } = vi.hoisted(() => ({ reconcileActionMock: vi.fn(), attestActionMock: vi.fn() }));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  reconcileDocumentExportAction: reconcileActionMock,
  attestDocumentMissingInZvooveAction: attestActionMock,
  exportApplicantDocumentsToZvooveAction: vi.fn(),
  verifyDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";
const LABEL = "Zvoove-Übertragung unklar – Abgleich erforderlich";
const RECONCILE_BUTTON = "Mit zvoove abgleichen";
const ATTEST_BUTTON = "Datei fehlt in zvoove";

const RESIDENCE = {
  requirementId: "req-ae",
  documentType: "residence_permit",
  isRequired: true,
  documentId: "doc-ae",
  status: "verified",
  originalFilename: "synthetic.pdf",
  uploadedAt: "2026-10-12T12:22:25Z",
  rejectionReason: null,
} satisfies OfficeApplicantDocumentItem;

const ENROLLMENT = { ...RESIDENCE, requirementId: "req-is", documentType: "university_enrollment_certificate", documentId: "doc-is" } satisfies OfficeApplicantDocumentItem;

function states(map: DocumentExportStates["states"], resourceType: DocumentExportStates["resourceType"] = "candidate"): DocumentExportStates {
  return { resourceType, states: map };
}

function renderSection(opts: { exportStates?: DocumentExportStates | null; workflowStatus?: OfficeWorkflowStatus | null } = {}) {
  return render(
    <ApplicantExportStateProvider>
      <ApplicantDocumentsSection
        applicantId={APPLICANT_ID}
        history={[]}
        documents={[RESIDENCE, ENROLLMENT]}
        exportStates={opts.exportStates === undefined ? states({ "doc-ae": "reconciliation_required", "doc-is": "exported" }) : opts.exportStates}
        workflowStatus={opts.workflowStatus === undefined ? "exported" : opts.workflowStatus}
      />
    </ApplicantExportStateProvider>,
  );
}

const rowFor = (label: string) => screen.getByRole("row", { name: new RegExp(label) });

async function openDialogAndSubmit(note: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: RECONCILE_BUTTON }));
  await user.type(screen.getByLabelText(/Begründung/), note);
  await user.click(screen.getByRole("button", { name: "Abgleich starten" }));
}

function result(partial: Partial<OfficeDocumentReconciliationResult> & { code: OfficeDocumentReconciliationResult["code"] }): OfficeDocumentReconciliationResult {
  return { success: false, ...partial };
}

beforeEach(() => {
  reconcileActionMock.mockReset();
  attestActionMock.mockReset();
  refreshMock.mockReset();
});

describe("uncertain transfer — label, explanation, action availability", () => {
  test("the misleading 'Prüfung erforderlich' is gone; the status names the real problem", () => {
    renderSection();

    expect(within(rowFor("Aufenthaltstitel")).getByText(LABEL)).toBeInTheDocument();
    expect(screen.queryByText("Prüfung erforderlich")).not.toBeInTheDocument();
  });

  test("an explanation says why the document is not re-sent, and both actions are offered once", () => {
    renderSection();

    expect(screen.getByText(/nicht automatisch erneut gesendet, damit keine doppelten Dateien entstehen/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: RECONCILE_BUTTON })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: ATTEST_BUTTON })).toHaveLength(1);
  });

  test("a document that was transferred shows no explanation and no action", () => {
    renderSection({ exportStates: states({ "doc-ae": "exported", "doc-is": "exported" }) });

    expect(screen.queryByRole("button", { name: RECONCILE_BUTTON })).not.toBeInTheDocument();
    expect(screen.queryByText(/nicht automatisch erneut gesendet/)).not.toBeInTheDocument();
  });

  test.each([
    ["the Zvoove target type is unknown", { exportStates: states({ "doc-ae": "reconciliation_required" }, null) }],
    ["the export states could not be loaded", { exportStates: null }],
    ["the applicant is not exported", { workflowStatus: "export_ready" as const }],
  ])("when %s the explanation stays but the action is NOT offered (the backend could not enforce its checks)", (_label, opts) => {
    renderSection(opts);

    expect(screen.queryByRole("button", { name: RECONCILE_BUTTON })).not.toBeInTheDocument();
  });
});

describe("reconcile dialog", () => {
  test("a reason is mandatory: the submit button stays disabled for a short note", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: RECONCILE_BUTTON }));

    expect(screen.getByRole("button", { name: "Abgleich starten" })).toBeDisabled();
    await user.type(screen.getByLabelText(/Begründung/), "ab");
    expect(screen.getByRole("button", { name: "Abgleich starten" })).toBeDisabled();
    await user.type(screen.getByLabelText(/Begründung/), "cdef");
    expect(screen.getByRole("button", { name: "Abgleich starten" })).toBeEnabled();
  });

  test("the dialog states that nothing is sent to Zvoove", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: RECONCILE_BUTTON }));

    expect(screen.getByText(/Es wird nichts an zvoove gesendet/)).toBeInTheDocument();
  });
});

describe("attestation: 'Datei fehlt in zvoove'", () => {
  async function openAttestDialog() {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: ATTEST_BUTTON }));
    return user;
  }

  test("is offered next to the search, and explains that the system cannot know and that someone with Zvoove access can confirm", async () => {
    renderSection();
    await openAttestDialog();

    expect(screen.getByText(/Das System kann das nicht selbst sicher feststellen/)).toBeInTheDocument();
    expect(screen.getByText(/Person mit zvoove-Zugriff/)).toBeInTheDocument();
    expect(screen.getByText(/Es wird nichts an zvoove gesendet/)).toBeInTheDocument();
  });

  test("needs BOTH the explicit confirmation and a reason before it can be submitted", async () => {
    renderSection();
    const user = await openAttestDialog();
    const submit = screen.getByRole("button", { name: "Bestätigung speichern" });

    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText(/Begründung/), "Kollegin hat in zvoove nachgesehen");
    expect(submit).toBeDisabled(); // reason alone is not enough
    await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    expect(submit).toBeEnabled();
  });

  test("the confirmation resets each time the dialog is opened", async () => {
    renderSection();
    const user = await openAttestDialog();
    await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));
    await user.click(screen.getByRole("button", { name: ATTEST_BUTTON }));

    expect(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/)).not.toBeChecked();
  });

  test("on success the row reads Übertragung fehlgeschlagen and the normal transfer action appears; the call carries the reason and the confirmation", async () => {
    attestActionMock.mockResolvedValue(result({ success: true, code: "released", documentState: { documentId: "doc-ae", state: "failed" } }));
    renderSection();
    const user = await openAttestDialog();

    await user.type(screen.getByLabelText(/Begründung/), "Kollegin hat in zvoove nachgesehen");
    await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    await user.click(screen.getByRole("button", { name: "Bestätigung speichern" }));

    await waitFor(() => expect(within(rowFor("Aufenthaltstitel")).getByText("Übertragung fehlgeschlagen")).toBeInTheDocument());
    expect(attestActionMock).toHaveBeenCalledWith(APPLICANT_ID, "doc-ae", "Kollegin hat in zvoove nachgesehen", true);
    expect(reconcileActionMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Neue Dokumente an zvoove übertragen" })).toBeInTheDocument();
  });

  test("a too recent row is refused with a clear message and stays uncertain", async () => {
    attestActionMock.mockResolvedValue(result({ code: "too_recent" }));
    renderSection();
    const user = await openAttestDialog();

    await user.type(screen.getByLabelText(/Begründung/), "Kollegin hat in zvoove nachgesehen");
    await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    await user.click(screen.getByRole("button", { name: "Bestätigung speichern" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/noch zu neu/));
    expect(within(rowFor("Aufenthaltstitel")).getByText(LABEL)).toBeInTheDocument();
  });

  test("if the file was found after all, the document is shown as transferred (evidence beats the attestation)", async () => {
    attestActionMock.mockResolvedValue(result({ success: true, code: "adopted_existing", documentState: { documentId: "doc-ae", state: "exported" } }));
    renderSection();
    const user = await openAttestDialog();

    await user.type(screen.getByLabelText(/Begründung/), "Kollegin hat in zvoove nachgesehen");
    await user.click(screen.getByLabelText(/Die Datei ist in zvoove nicht vorhanden/));
    await user.click(screen.getByRole("button", { name: "Bestätigung speichern" }));

    await waitFor(() => expect(within(rowFor("Aufenthaltstitel")).getByText("Exportiert")).toBeInTheDocument());
  });
});

describe("reconcile result handling (from the action result alone)", () => {
  test("file found in Zvoove: the row reads Exportiert and the action disappears", async () => {
    reconcileActionMock.mockResolvedValue(
      result({ success: true, code: "adopted_existing", documentState: { documentId: "doc-ae", state: "exported" } }),
    );
    renderSection();

    await openDialogAndSubmit("Datei in zvoove vorhanden");

    await waitFor(() => expect(within(rowFor("Aufenthaltstitel")).getByText("Exportiert")).toBeInTheDocument());
    expect(reconcileActionMock).toHaveBeenCalledWith(APPLICANT_ID, "doc-ae", "Datei in zvoove vorhanden");
    expect(screen.queryByRole("button", { name: RECONCILE_BUTTON })).not.toBeInTheDocument();
    expect(screen.getByText(/als übertragen markiert/)).toBeInTheDocument();
  });

  test("a search that finds nothing changes nothing and says it is no proof of absence", async () => {
    reconcileActionMock.mockResolvedValue(result({ code: "no_match_found" }));
    renderSection();

    await openDialogAndSubmit("Erneuter Versuch");

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/kein Beweis, dass sie fehlt/));
    expect(within(rowFor("Aufenthaltstitel")).getByText(LABEL)).toBeInTheDocument();
    expect(attestActionMock).not.toHaveBeenCalled();
  });

  test("an unclear check changes nothing: the row stays uncertain, the reason is shown, the action stays available", async () => {
    reconcileActionMock.mockResolvedValue(result({ code: "unclear" }));
    renderSection();

    await openDialogAndSubmit("Erneuter Versuch");

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/nicht eindeutig/));
    expect(within(rowFor("Aufenthaltstitel")).getByText(LABEL)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: RECONCILE_BUTTON })).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("a rejected-too-early check says to retry later and changes nothing", async () => {
    reconcileActionMock.mockResolvedValue(result({ code: "too_recent" }));
    renderSection();

    await openDialogAndSubmit("Erneuter Versuch");

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/noch zu neu/));
    expect(within(rowFor("Aufenthaltstitel")).getByText(LABEL)).toBeInTheDocument();
  });

  test("a thrown action leaves the row untouched and shows a generic message", async () => {
    reconcileActionMock.mockRejectedValue(new Error("network"));
    renderSection();

    await openDialogAndSubmit("Erneuter Versuch");

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/unerwarteter Fehler/));
    expect(within(rowFor("Aufenthaltstitel")).getByText(LABEL)).toBeInTheDocument();
  });

  test("the already exported document in the same list is never touched", async () => {
    reconcileActionMock.mockResolvedValue(
      result({ success: true, code: "adopted_existing", documentState: { documentId: "doc-ae", state: "exported" } }),
    );
    renderSection();

    await openDialogAndSubmit("Datei fehlt in zvoove");

    await waitFor(() => expect(within(rowFor("Aufenthaltstitel")).getByText("Exportiert")).toBeInTheDocument());
    expect(within(rowFor("Immatrikulationsbescheinigung")).getByText("Exportiert")).toBeInTheDocument();
  });
});
