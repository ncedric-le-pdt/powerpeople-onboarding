// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentsForm, type ClientDocumentRecord } from "@/components/onboarding/documents-form";
import {
  completeDocumentsStepAction,
  completeNachreichungAction,
} from "@/app/onboarding/[resumeTokenId]/documents/actions";
import type { DocumentRequirementRecord, DocumentCompletion } from "@/lib/applicants/document-service";

vi.mock("@/app/onboarding/[resumeTokenId]/documents/actions", () => ({
  completeDocumentsStepAction: vi.fn(),
  completeNachreichungAction: vi.fn(),
  prepareDocumentUploadAction: vi.fn(),
  confirmDocumentUploadAction: vi.fn(),
  confirmDocumentReplacementAction: vi.fn(),
  supersedeDocumentAction: vi.fn(),
  createDocumentDownloadUrlAction: vi.fn(),
}));

const pushMock = vi.fn();
const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
}));

// Isolates DocumentsForm's own grouping/read-only/completion-display
// logic from DocumentUploadRow's upload machinery, per the ticket's
// explicit suggestion — only the props DocumentsForm passes down (which
// requirement, which documents, readOnly) matter to these tests.
vi.mock("@/components/onboarding/document-upload-row", () => ({
  DocumentUploadRow: (props: {
    requirement: DocumentRequirementRecord;
    activeDocuments: ClientDocumentRecord[];
    readOnly: boolean;
  }) => (
    <div
      data-testid={`upload-row-${props.requirement.documentType}`}
      data-read-only={String(props.readOnly)}
      data-document-count={props.activeDocuments.length}
    >
      {props.requirement.documentType}
    </div>
  ),
}));

const mockedCompleteAction = vi.mocked(completeDocumentsStepAction);
const mockedFinishAction = vi.mocked(completeNachreichungAction);

const RESUME_TOKEN_ID = "77777777-7777-4777-8777-777777777777";

function req(overrides: Partial<DocumentRequirementRecord> = {}): DocumentRequirementRecord {
  return {
    id: `req-${overrides.documentType ?? "future_required_document"}`,
    documentType: "future_required_document",
    isRequired: true,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: 2,
    openForPostSubmissionReupload: false,
    ...overrides,
  };
}

const COMPLETION_INCOMPLETE: DocumentCompletion = {
  requiredCount: 2,
  completedRequiredCount: 1,
  isComplete: false,
};
const COMPLETION_COMPLETE: DocumentCompletion = {
  requiredCount: 2,
  completedRequiredCount: 2,
  isComplete: true,
};

function renderForm(
  overrides: Partial<{
    applicantStatus: string;
    requirements: DocumentRequirementRecord[];
    documents: ClientDocumentRecord[];
    completion: DocumentCompletion;
    nachreichung: { finished: boolean } | null;
  }> = {},
) {
  return render(
    <DocumentsForm
      resumeTokenId={RESUME_TOKEN_ID}
      applicantStatus={overrides.applicantStatus ?? "in_progress"}
      initialRequirements={
        overrides.requirements ?? [
          req({ documentType: "future_required_document", isRequired: true }),
          req({
            documentType: "infection_protection_instruction",
            id: "req-ipi",
            isRequired: true,
            maxFiles: 1,
          }),
        ]
      }
      initialDocuments={overrides.documents ?? []}
      initialCompletion={overrides.completion ?? COMPLETION_INCOMPLETE}
      nachreichung={overrides.nachreichung ?? null}
    />,
  );
}

describe("DocumentsForm — grouping", () => {
  test("renders the required-documents heading only — Optionale Dokumente is completely absent (Ticket 5.13.1)", () => {
    renderForm();

    expect(screen.getByRole("heading", { name: "Erforderliche Dokumente" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Optionale Dokumente" })).not.toBeInTheDocument();
    expect(screen.queryByText("Optionale Dokumente")).not.toBeInTheDocument();
  });

  test("renders only the requirements it was given (page-level filtering is upstream, out of this component's own logic)", () => {
    renderForm();

    expect(screen.getByTestId("upload-row-future_required_document")).toBeInTheDocument();
    expect(screen.getByTestId("upload-row-infection_protection_instruction")).toBeInTheDocument();
    // No fabricated/extra rows for requirement types never passed in.
    expect(screen.queryByTestId("upload-row-work_permit")).not.toBeInTheDocument();
  });

  test("every rendered requirement lives under 'Erforderliche Dokumente' — there is only ever one section", () => {
    renderForm();

    const requiredSection = screen.getByRole("heading", { name: "Erforderliche Dokumente" })
      .closest("section")!;

    expect(requiredSection).toContainElement(screen.getByTestId("upload-row-future_required_document"));
    expect(requiredSection).toContainElement(
      screen.getByTestId("upload-row-infection_protection_instruction"),
    );
    expect(document.querySelectorAll("section")).toHaveLength(1);
  });

  test("an isRequired=false requirement passed in is not rendered anywhere, and never surfaces an empty optional wrapper", () => {
    renderForm({
      requirements: [
        req({ documentType: "future_required_document", isRequired: true }),
        req({ documentType: "school_certificate", id: "req-school", isRequired: false, maxFiles: 1 }),
      ],
    });

    expect(screen.getByTestId("upload-row-future_required_document")).toBeInTheDocument();
    expect(screen.queryByTestId("upload-row-school_certificate")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Optionale Dokumente" })).not.toBeInTheDocument();
    expect(document.querySelectorAll("section")).toHaveLength(1);
  });

  test("required completion count displays exactly the provided RPC result, with no client-side recomputation", () => {
    renderForm({
      completion: { requiredCount: 5, completedRequiredCount: 3, isComplete: false },
    });

    expect(
      screen.getByText("3 von 5 erforderlichen Dokumenten hochgeladen. Fehlende Dokumente können Sie auch später noch nachreichen."),
    ).toBeInTheDocument();
  });

  test("a complete required set shows the completion message instead of a count", () => {
    renderForm({ completion: COMPLETION_COMPLETE });

    expect(screen.getByText("Alle erforderlichen Dokumente wurden hochgeladen.")).toBeInTheDocument();
  });

  test("each requirement's active documents are scoped to it, not shared across rows", () => {
    renderForm({
      requirements: [
        req({ documentType: "future_required_document", id: "req-a", isRequired: true }),
        req({ documentType: "infection_protection_instruction", id: "req-b", isRequired: true }),
      ],
      documents: [
        {
          id: "doc-1",
          requirementId: "req-a",
          documentType: "future_required_document",
          originalFilename: "id.pdf",
          mimeType: "application/pdf",
          fileSize: 100,
          status: "uploaded",
          uploadedAt: "2026-01-01T00:00:00.000Z",
          verifiedAt: null,
          rejectedAt: null,
          rejectionReason: null,
        },
      ],
    });

    expect(screen.getByTestId("upload-row-future_required_document")).toHaveAttribute("data-document-count", "1");
    expect(screen.getByTestId("upload-row-infection_protection_instruction")).toHaveAttribute(
      "data-document-count",
      "0",
    );
  });
});

describe("DocumentsForm — read-only/submitted behavior", () => {
  test.each(["submitted", "completed", "archived"])(
    "applicantStatus=%s shows the read-only notice and hides the footer",
    (status) => {
      renderForm({ applicantStatus: status });

      expect(
        screen.getByText(
          "Diese Bewerbung wurde bereits eingereicht. Änderungen an Dokumenten sind nicht mehr möglich.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Speichern und weiter" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Zurück" })).not.toBeInTheDocument();
    },
  );

  test("applicantStatus=in_progress shows the editable footer, not the read-only notice", () => {
    renderForm({ applicantStatus: "in_progress" });

    expect(
      screen.queryByText(
        "Diese Bewerbung wurde bereits eingereicht. Änderungen an Dokumenten sind nicht mehr möglich.",
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Speichern und weiter" })).toBeInTheDocument();
  });

  test("read-only state passes readOnly=true through to every DocumentUploadRow", () => {
    renderForm({ applicantStatus: "submitted" });

    expect(screen.getByTestId("upload-row-future_required_document")).toHaveAttribute("data-read-only", "true");
    expect(screen.getByTestId("upload-row-infection_protection_instruction")).toHaveAttribute(
      "data-read-only",
      "true",
    );
  });

  test("in-progress state passes readOnly=false through to every DocumentUploadRow", () => {
    renderForm({ applicantStatus: "in_progress" });

    expect(screen.getByTestId("upload-row-future_required_document")).toHaveAttribute("data-read-only", "false");
  });
});

describe("DocumentsForm — navigation and completion action", () => {
  test("the back link points to the additional-info step", () => {
    renderForm();

    expect(screen.getByRole("link", { name: "Zurück" })).toHaveAttribute(
      "href",
      `/onboarding/${RESUME_TOKEN_ID}/additional-info`,
    );
  });

  test("clicking 'Speichern und weiter' calls the completion action and navigates to review on success", async () => {
    const user = userEvent.setup();
    mockedCompleteAction.mockResolvedValue({ success: true });
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(mockedCompleteAction).toHaveBeenCalledWith(RESUME_TOKEN_ID));
    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(`/onboarding/${RESUME_TOKEN_ID}/review`),
    );
  });

  test("completion is non-blocking — succeeds even when required documents are still missing", async () => {
    const user = userEvent.setup();
    mockedCompleteAction.mockResolvedValue({ success: true });
    renderForm({ completion: COMPLETION_INCOMPLETE });

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    await waitFor(() => expect(pushMock).toHaveBeenCalled());
  });

  test("a completion failure renders with role=alert and does not navigate", async () => {
    const user = userEvent.setup();
    mockedCompleteAction.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderForm();

    await user.click(screen.getByRole("button", { name: "Speichern und weiter" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
    expect(pushMock).not.toHaveBeenCalled();
  });

  test("the complete button is disabled while the action is pending", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true }) => void;
    mockedCompleteAction.mockImplementation(
      () => new Promise((resolve) => { resolveAction = resolve; }),
    );
    renderForm();

    const button = screen.getByRole("button", { name: "Speichern und weiter" });
    await user.click(button);

    await waitFor(() => expect(button).toBeDisabled());
    resolveAction({ success: true });
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
  });
});

describe("DocumentsForm — Nachreichung completion (P1-B)", () => {
  const REQUESTED = req({
    documentType: "infection_protection_instruction",
    id: "req-ipi",
    isRequired: true,
    maxFiles: 1,
    openForPostSubmissionReupload: true,
  });

  function uploadedDoc(status: ClientDocumentRecord["status"]): ClientDocumentRecord {
    return {
      id: "doc-ipi",
      requirementId: "req-ipi",
      documentType: "infection_protection_instruction",
      originalFilename: "belehrung.pdf",
      mimeType: "application/pdf",
      fileSize: 100,
      status,
      uploadedAt: "2026-09-01T10:00:00.000Z",
      verifiedAt: null,
      rejectedAt: null,
      rejectionReason: null,
    };
  }

  test("a submitted applicant with a still-missing requested document sees the restricted-upload notice, no success yet", () => {
    renderForm({ applicantStatus: "submitted", requirements: [REQUESTED], documents: [] });

    expect(screen.getByText(/Sie können nur die unten gekennzeichneten, angeforderten/)).toBeInTheDocument();
    expect(screen.queryByText(/Vielen Dank/)).not.toBeInTheDocument();
    expect(screen.getByTestId("upload-row-infection_protection_instruction")).toHaveAttribute("data-read-only", "false");
  });

  const OTHER_REQUESTED = req({
    documentType: "residence_permit",
    id: "req-rp",
    isRequired: true,
    maxFiles: 1,
    openForPostSubmissionReupload: true,
  });
  const THANKS = "Vielen Dank! Wir haben Ihre hochgeladenen Dokumente erhalten.";

  test("uploading alone never shows the final thank-you; the Fertig button is offered instead", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: false },
    });

    expect(screen.queryByText(THANKS)).not.toBeInTheDocument();
    expect(screen.queryByText(/erfolgreich nachgereicht/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fertig" })).toBeEnabled();
    // Still no wizard footer — the applicant is not sent back through onboarding.
    expect(screen.queryByRole("button", { name: "Speichern und weiter" })).not.toBeInTheDocument();
  });

  test("Fertig is offered even when nothing requested has been uploaded yet (0 of N)", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED, OTHER_REQUESTED],
      documents: [],
      nachreichung: { finished: false },
    });

    expect(screen.getByRole("button", { name: "Fertig" })).toBeEnabled();
    expect(screen.queryByText(/Vielen Dank/)).not.toBeInTheDocument();
  });

  test("0-of-N Fertig calls the action and refreshes", async () => {
    const user = userEvent.setup();
    mockedFinishAction.mockReset();
    mockedFinishAction.mockResolvedValue({ success: true });
    refreshMock.mockReset();
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED, OTHER_REQUESTED],
      documents: [],
      nachreichung: { finished: false },
    });

    await user.click(screen.getByRole("button", { name: "Fertig" }));

    expect(mockedFinishAction).toHaveBeenCalledWith(RESUME_TOKEN_ID);
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("after 0-of-N Fertig: session finished, everything still outstanding and can be submitted later", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED, OTHER_REQUESTED],
      documents: [],
      nachreichung: { finished: true },
    });

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Vielen Dank! Wir haben Ihre Rückmeldung erhalten.");
    expect(status).not.toHaveTextContent("hochgeladenen Dokumente erhalten");
    expect(status).toHaveTextContent(/Noch ausstehend: .*Aufenthaltstitel/);
    expect(status).toHaveTextContent(/Noch ausstehend: .*Infektionsschutzbelehrung/);
    expect(status).toHaveTextContent("später nachreichen");
    expect(status).not.toHaveTextContent("Sie müssen nichts weiter tun");
    expect(screen.queryByRole("button", { name: "Fertig" })).not.toBeInTheDocument();
  });

  test("clicking Fertig calls the action once with the resume token id and refreshes (double click is safe)", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: { success: true }) => void;
    mockedFinishAction.mockReset();
    mockedFinishAction.mockImplementation(() => new Promise((resolve) => { resolveAction = resolve; }));
    refreshMock.mockReset();
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: false },
    });

    const button = screen.getByRole("button", { name: "Fertig" });
    await user.dblClick(button);

    expect(mockedFinishAction).toHaveBeenCalledTimes(1);
    expect(mockedFinishAction).toHaveBeenCalledWith(RESUME_TOKEN_ID);
    await waitFor(() => expect(button).toBeDisabled());
    resolveAction({ success: true });
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("a failed Fertig shows an error and keeps the button available", async () => {
    const user = userEvent.setup();
    mockedFinishAction.mockReset();
    mockedFinishAction.mockResolvedValue({ success: false, error: "Fehler." });
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: false },
    });

    await user.click(screen.getByRole("button", { name: "Fertig" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(screen.getByRole("button", { name: "Fertig" })).toBeEnabled();
  });

  test("after Fertig with everything requested supplied: thank-you, no Fertig button", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: true },
    });

    expect(screen.getByRole("status")).toHaveTextContent(THANKS);
    expect(screen.getByRole("status")).toHaveTextContent("prüft Ihre Dokumente");
    expect(screen.queryByText(/Noch ausstehend/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fertig" })).not.toBeInTheDocument();
  });

  test("partial Fertig: thank-you names what is still outstanding and does not claim nothing is missing", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED, OTHER_REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: true },
    });

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(THANKS);
    expect(status).toHaveTextContent("Noch ausstehend: Aufenthaltstitel");
    expect(status).toHaveTextContent("später nachreichen");
    expect(status).not.toHaveTextContent("Sie müssen nichts weiter tun");
  });

  test("Fertig works with only some of several requested documents uploaded", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED, OTHER_REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: false },
    });

    expect(screen.getByRole("button", { name: "Fertig" })).toBeEnabled();
  });

  test("a rejected re-upload does not count as supplied: no thank-you yet, Fertig still offered", () => {
    renderForm({
      applicantStatus: "submitted",
      requirements: [REQUESTED],
      documents: [uploadedDoc("rejected")],
      nachreichung: { finished: false },
    });

    expect(screen.queryByText(THANKS)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fertig" })).toBeEnabled();
  });

  test("an in_progress applicant never sees the Nachreichung confirmation", () => {
    renderForm({
      applicantStatus: "in_progress",
      requirements: [REQUESTED],
      documents: [uploadedDoc("uploaded")],
      nachreichung: { finished: true },
    });

    expect(screen.queryByText(THANKS)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fertig" })).not.toBeInTheDocument();
  });
});
