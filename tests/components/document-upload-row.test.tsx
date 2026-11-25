// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import {
  prepareDocumentUploadAction,
  confirmDocumentUploadAction,
  confirmDocumentReplacementAction,
  supersedeDocumentAction,
  abandonPendingDocumentUploadAction,
  createDocumentDownloadUrlAction,
} from "@/app/onboarding/[resumeTokenId]/documents/actions";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";

vi.mock("@/app/onboarding/[resumeTokenId]/documents/actions", () => ({
  prepareDocumentUploadAction: vi.fn(),
  confirmDocumentUploadAction: vi.fn(),
  confirmDocumentReplacementAction: vi.fn(),
  supersedeDocumentAction: vi.fn(),
  abandonPendingDocumentUploadAction: vi.fn(),
  createDocumentDownloadUrlAction: vi.fn(),
}));

// Deliberately NOT set: the browser must not depend on the build-time
// NEXT_PUBLIC_SUPABASE_URL (see the regression test below).
delete process.env.NEXT_PUBLIC_SUPABASE_URL;

const mockedPrepare = vi.mocked(prepareDocumentUploadAction);
const mockedConfirm = vi.mocked(confirmDocumentUploadAction);
const mockedConfirmReplacement = vi.mocked(confirmDocumentReplacementAction);
const mockedSupersede = vi.mocked(supersedeDocumentAction);
const mockedAbandon = vi.mocked(abandonPendingDocumentUploadAction);
const mockedDownload = vi.mocked(createDocumentDownloadUrlAction);

const RESUME_TOKEN_ID = "66666666-6666-4666-8666-666666666666";

// Minimal fake XMLHttpRequest — DocumentUploadRow uploads directly via
// XHR (for real upload-progress events, see its own module comment),
// never through fetch/axios, so a fetch mock would miss it entirely.
// Real network calls are never made; every instance is driven manually
// from the test via .status/.onload()/.onerror()/.upload.onprogress().
class FakeXMLHttpRequest {
  static instances: FakeXMLHttpRequest[] = [];
  method = "";
  url = "";
  status = 200;
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  requestHeaders: Record<string, string> = {};
  body: FormData | null = null;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
    FakeXMLHttpRequest.instances.push(this);
  }
  setRequestHeader(key: string, value: string) {
    this.requestHeaders[key] = value;
  }
  send(body: FormData) {
    this.body = body;
  }
}

async function latestXhr(): Promise<FakeXMLHttpRequest> {
  await waitFor(() => expect(FakeXMLHttpRequest.instances.length).toBeGreaterThan(0));
  return FakeXMLHttpRequest.instances[FakeXMLHttpRequest.instances.length - 1];
}

async function completeUploadSuccessfully() {
  const xhr = await latestXhr();
  xhr.status = 200;
  xhr.onload?.();
}

async function failUploadNetwork() {
  const xhr = await latestXhr();
  xhr.onerror?.();
}

beforeEach(() => {
  FakeXMLHttpRequest.instances = [];
  vi.stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
});

// A generic required document type with no catalog definition and no
// skip-choice gate: exercises the plain "required, upload control shown
// immediately" path, which no active catalog type uses any more since
// identity_document was retired (Ticket P1). Renders with the generic
// "Dokument" label.
const GENERIC_REQUIRED_TYPE = "future_required_document";

function requirement(overrides: Partial<DocumentRequirementRecord> = {}): DocumentRequirementRecord {
  return {
    id: "11111111-aaaa-4aaa-8aaa-111111111111",
    documentType: GENERIC_REQUIRED_TYPE,
    isRequired: true,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: 2,
    openForPostSubmissionReupload: false,
    ...overrides,
  };
}

function activeDocument(overrides: Partial<ClientDocumentRecord> = {}): ClientDocumentRecord {
  return {
    id: "22222222-bbbb-4bbb-8bbb-222222222222",
    requirementId: "11111111-aaaa-4aaa-8aaa-111111111111",
    documentType: GENERIC_REQUIRED_TYPE,
    originalFilename: "passport.pdf",
    mimeType: "application/pdf",
    fileSize: 1024,
    status: "uploaded",
    uploadedAt: "2026-01-01T10:00:00.000Z",
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ...overrides,
  };
}

function renderRow(
  overrides: Partial<{
    requirement: DocumentRequirementRecord;
    activeDocuments: ClientDocumentRecord[];
    readOnly: boolean;
    onDocumentsChanged: () => void;
  }> = {},
) {
  const onDocumentsChanged = overrides.onDocumentsChanged ?? vi.fn();
  const utils = render(
    <DocumentUploadRow
      resumeTokenId={RESUME_TOKEN_ID}
      requirement={overrides.requirement ?? requirement()}
      activeDocuments={overrides.activeDocuments ?? []}
      onDocumentsChanged={onDocumentsChanged}
      readOnly={overrides.readOnly ?? false}
    />,
  );
  return { ...utils, onDocumentsChanged };
}

function pdfFile(name = "test-document.pdf") {
  return new File(["%PDF-1.4 fake content"], name, { type: "application/pdf" });
}

describe("DocumentUploadRow — empty state and guidance", () => {
  test("an empty requirement shows the upload control when editable", () => {
    renderRow({ requirement: requirement(), activeDocuments: [] });

    expect(screen.getByLabelText(/^Dokument auswählen$/)).toBeInTheDocument();
    expect(screen.getByText("Noch nicht hochgeladen.")).toBeInTheDocument();
  });

  test("accepted description and max-files guidance render", () => {
    renderRow({ requirement: requirement({ documentType: "infection_protection_instruction", maxFiles: 2 }) });

    expect(screen.getByText("Nachweis über die Belehrung nach dem Infektionsschutzgesetz.")).toBeInTheDocument();
    expect(screen.getByText("Maximal 2 Dateien")).toBeInTheDocument();
  });

  test("a maxFiles of 1 renders the singular guidance text", () => {
    renderRow({ requirement: requirement({ maxFiles: 1 }) });

    expect(screen.getByText("Maximal 1 Datei")).toBeInTheDocument();
  });
});

// Ticket 5.13.1: the badge and empty-state wording are driven by
// isVisuallyRequired, not raw requirement.isRequired — school_certificate/
// university_enrollment_certificate must show as "Erforderlich" even
// though their underlying is_required stays false (non-blocking).
describe("DocumentUploadRow — required/optional classification", () => {
  test("isRequired=true shows the Erforderlich badge", () => {
    renderRow({ requirement: requirement({ isRequired: true }) });

    expect(screen.getByText("Erforderlich")).toBeInTheDocument();
    expect(screen.queryByText("Optional")).not.toBeInTheDocument();
  });

  test("isRequired=false on an ordinary document type shows the Optional badge", async () => {
    const user = userEvent.setup();
    renderRow({
      requirement: requirement({ isRequired: false, documentType: "some_future_optional_type" }),
    });

    expect(screen.getByText("Optional")).toBeInTheDocument();
    expect(screen.queryByText("Erforderlich")).not.toBeInTheDocument();

    // A zero-document, non-required row now shows the Jetzt/Später choice
    // gate first (Ticket UX refinement, Change 4) — the old immediate
    // placeholder text only reappears once a choice has been made.
    await user.click(screen.getByRole("button", { name: "Später hochladen" }));
    expect(screen.getByText("Keine Datei hochgeladen.")).toBeInTheDocument();
  });

  test("school_certificate shows Erforderlich even though isRequired is false", async () => {
    const user = userEvent.setup();
    renderRow({
      requirement: requirement({
        isRequired: false,
        documentType: "school_certificate",
      }),
    });

    expect(screen.getByText("Erforderlich")).toBeInTheDocument();
    expect(screen.queryByText("Optional")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Später hochladen" }));
    expect(screen.getByText("Noch nicht hochgeladen.")).toBeInTheDocument();
  });

  test("university_enrollment_certificate shows Erforderlich even though isRequired is false", () => {
    renderRow({
      requirement: requirement({
        isRequired: false,
        documentType: "university_enrollment_certificate",
      }),
    });

    expect(screen.getByText("Erforderlich")).toBeInTheDocument();
    expect(screen.queryByText("Optional")).not.toBeInTheDocument();
  });
});

// UX refinement ticket, Change 4: every non-blocking document type
// (school_certificate, university_enrollment_certificate, residence_permit,
// work_permit) shares this one gate instead of four separate UX
// implementations — gated purely on `!requirement.isRequired` with zero
// active documents, per the component's own doc comment.
describe("DocumentUploadRow — Jetzt/Später later-upload choice gate", () => {
  test("shows the gate for a non-required, empty, editable row", () => {
    renderRow({ requirement: requirement({ isRequired: false, documentType: "school_certificate" }) });

    expect(
      screen.getByText("Möchten Sie Schulbescheinigung jetzt hochladen oder später nachreichen?"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Jetzt hochladen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Später hochladen" })).toBeInTheDocument();
    expect(screen.queryByLabelText(/auswählen/)).not.toBeInTheDocument();
  });

  test("does not show the gate for a required document", () => {
    renderRow({ requirement: requirement({ isRequired: true }) });

    expect(screen.queryByRole("button", { name: "Jetzt hochladen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Später hochladen" })).not.toBeInTheDocument();
  });

  test("does not show the gate when the row is read-only", () => {
    renderRow({
      requirement: requirement({ isRequired: false, documentType: "school_certificate" }),
      readOnly: true,
    });

    expect(screen.queryByRole("button", { name: "Jetzt hochladen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Später hochladen" })).not.toBeInTheDocument();
  });

  test("does not show the gate once a document already exists", () => {
    renderRow({
      requirement: requirement({ isRequired: false, documentType: "school_certificate" }),
      activeDocuments: [activeDocument({ documentType: "school_certificate" })],
    });

    expect(screen.queryByRole("button", { name: "Jetzt hochladen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Später hochladen" })).not.toBeInTheDocument();
  });

  test("choosing Jetzt hochladen reveals the upload control", async () => {
    const user = userEvent.setup();
    renderRow({ requirement: requirement({ isRequired: false, documentType: "school_certificate" }) });

    await user.click(screen.getByRole("button", { name: "Jetzt hochladen" }));

    expect(screen.queryByRole("button", { name: "Jetzt hochladen" })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Schulbescheinigung auswählen/)).toBeInTheDocument();
  });

  test("choosing Später hochladen shows an acknowledgement note and still leaves the upload control available for later, without blocking anything", async () => {
    const user = userEvent.setup();
    renderRow({ requirement: requirement({ isRequired: false, documentType: "school_certificate" }) });

    await user.click(screen.getByRole("button", { name: "Später hochladen" }));

    expect(screen.queryByRole("button", { name: "Später hochladen" })).not.toBeInTheDocument();
    expect(screen.getByText("Sie können Schulbescheinigung jederzeit nachreichen.")).toBeInTheDocument();
    // Choosing "später" is an acknowledgement, not a lockout — the
    // applicant can still change their mind and upload immediately.
    expect(screen.getByLabelText(/Schulbescheinigung auswählen/)).toBeInTheDocument();
  });
});

// Mannheim pilot ticket: Infektionsschutzbelehrung reuses the exact same
// gate mechanism as the four non-required types above (see
// showsSkipUploadChoice in document-requirements.ts), despite its own
// is_required staying true — only the skip button's label ("Überspringen"
// instead of "Später hochladen") differs for this one document type.
describe("DocumentUploadRow — Infektionsschutzbelehrung skip and external link", () => {
  function infectionRequirement(overrides: Partial<DocumentRequirementRecord> = {}) {
    return requirement({
      documentType: "infection_protection_instruction",
      isRequired: true,
      ...overrides,
    });
  }

  test("shows the Überspringen choice gate even though isRequired is true", () => {
    renderRow({ requirement: infectionRequirement() });

    expect(screen.getByRole("button", { name: "Jetzt hochladen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Überspringen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Später hochladen" })).not.toBeInTheDocument();
  });

  test("does not show the gate once a document already exists", () => {
    renderRow({
      requirement: infectionRequirement(),
      activeDocuments: [activeDocument({ documentType: "infection_protection_instruction" })],
    });

    expect(screen.queryByRole("button", { name: "Jetzt hochladen" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Überspringen" })).not.toBeInTheDocument();
  });

  test("does not show the gate when the row is read-only", () => {
    renderRow({ requirement: infectionRequirement(), readOnly: true });

    expect(screen.queryByRole("button", { name: "Überspringen" })).not.toBeInTheDocument();
  });

  test("clicking Überspringen does not mark the document as uploaded and leaves the upload control available", async () => {
    const user = userEvent.setup();
    renderRow({ requirement: infectionRequirement() });

    await user.click(screen.getByRole("button", { name: "Überspringen" }));

    expect(screen.queryByRole("button", { name: "Überspringen" })).not.toBeInTheDocument();
    expect(screen.getByText("Sie können Infektionsschutzbelehrung jederzeit nachreichen.")).toBeInTheDocument();
    expect(screen.queryByText("Hochgeladen")).not.toBeInTheDocument();
    // The applicant can still change their mind and upload right away —
    // skipping is an acknowledgement, not a lockout.
    expect(screen.getByLabelText(/Infektionsschutzbelehrung auswählen/)).toBeInTheDocument();
  });

  test("the applicant can upload after skipping", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "infection-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/infection_protection_instruction/infection-doc-id.pdf?token=upload-token",
    });
    mockedConfirm.mockResolvedValue({ success: true });
    const { onDocumentsChanged } = renderRow({ requirement: infectionRequirement() });

    await user.click(screen.getByRole("button", { name: "Überspringen" }));
    await user.upload(screen.getByLabelText(/Infektionsschutzbelehrung auswählen/), pdfFile());

    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenCalledWith(
        RESUME_TOKEN_ID,
        expect.objectContaining({ requirementId: infectionRequirement().id }),
      ),
    );
    await completeUploadSuccessfully();
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "infection-doc-id" }));
    await waitFor(() => expect(onDocumentsChanged).toHaveBeenCalledTimes(1));
  });

  test("choosing Jetzt hochladen reveals the upload control immediately", async () => {
    const user = userEvent.setup();
    renderRow({ requirement: infectionRequirement() });

    await user.click(screen.getByRole("button", { name: "Jetzt hochladen" }));

    expect(screen.queryByRole("button", { name: "Überspringen" })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Infektionsschutzbelehrung auswählen/)).toBeInTheDocument();
  });

  test("renders the external Infektionsbelehrung link with the exact confirmed URL", () => {
    renderRow({ requirement: infectionRequirement() });

    const link = screen.getByRole("link", { name: "Noch keine Infektionsbelehrung? Online durchführen" });
    expect(link).toHaveAttribute("href", "https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung");
  });

  test("the external link opens safely in a new tab", () => {
    renderRow({ requirement: infectionRequirement() });

    const link = screen.getByRole("link", { name: "Noch keine Infektionsbelehrung? Online durchführen" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toEqual(expect.stringContaining("noopener"));
    expect(link.getAttribute("rel")).toEqual(expect.stringContaining("noreferrer"));
  });

  test("the external link renders regardless of the gate/skip state (never auto-navigates)", async () => {
    const user = userEvent.setup();
    renderRow({ requirement: infectionRequirement() });
    await user.click(screen.getByRole("button", { name: "Überspringen" }));

    expect(
      screen.getByRole("link", { name: "Noch keine Infektionsbelehrung? Online durchführen" }),
    ).toBeInTheDocument();
  });

  test("no other document type shows the external Infektionsbelehrung link", () => {
    renderRow({ requirement: requirement({ documentType: "residence_permit" }) });

    expect(
      screen.queryByRole("link", { name: "Noch keine Infektionsbelehrung? Online durchführen" }),
    ).not.toBeInTheDocument();
  });
});

describe("DocumentUploadRow — upload sequence", () => {
  test("selecting a valid file runs prepare -> upload -> confirm, then refreshes state", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    mockedConfirm.mockResolvedValue({ success: true });
    const { onDocumentsChanged } = renderRow();

    const input = screen.getByLabelText(/^Dokument auswählen$/);
    await user.upload(input, pdfFile());

    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
        requirementId: requirement().id,
        originalFilename: "test-document.pdf",
        mimeType: "application/pdf",
        fileSize: expect.any(Number),
        replacedDocumentId: null,
        side: null,
      }),
    );

    await completeUploadSuccessfully();

    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "new-doc-id" }));
    await waitFor(() => expect(onDocumentsChanged).toHaveBeenCalledTimes(1));
  });

  test("a prepare failure shows the error and stops before uploading", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Upload fehlgeschlagen");
    expect(FakeXMLHttpRequest.instances).toHaveLength(0);
  });

  test("an upload (network) failure shows an accurate transfer error and frees the prepared row", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    await failUploadNetwork();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Die Datei konnte nicht übertragen werden.");
    expect(mockedConfirm).not.toHaveBeenCalled();
    expect(mockedAbandon).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "new-doc-id" });
  });

  test("an upload (network) failure releases the prepared pending row and refreshes the list", async () => {
    const user = userEvent.setup();
    mockedAbandon.mockResolvedValue({ success: true });
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    const { onDocumentsChanged } = renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    await failUploadNetwork();

    await screen.findByRole("alert");
    expect(mockedAbandon).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "new-doc-id" });
    expect(onDocumentsChanged).toHaveBeenCalled();
  });

  test("a failing release does not hide the upload error", async () => {
    const user = userEvent.setup();
    mockedAbandon.mockRejectedValue(new Error("network"));
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    await failUploadNetwork();

    expect(await screen.findByRole("alert")).toHaveTextContent("Die Datei konnte nicht übertragen werden.");
  });

  test("a confirm failure shows the error after a successful upload", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    mockedConfirm.mockResolvedValue({
      success: false,
      error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    const { onDocumentsChanged } = renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    await completeUploadSuccessfully();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    );
    // The pending row prepare created is released (so a retry is not blocked
    // by a full file slot) and the list refreshed to show the real state.
    expect(mockedAbandon).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "new-doc-id" });
    expect(onDocumentsChanged).toHaveBeenCalled();
  });

  test("a stranded pending_upload file can be re-confirmed", async () => {
    const user = userEvent.setup();
    mockedConfirm.mockResolvedValue({ success: true });
    const doc = activeDocument({ status: "pending_upload" });
    const { onDocumentsChanged } = renderRow({ activeDocuments: [doc] });

    await user.click(screen.getByRole("button", { name: "Erneut bestätigen" }));

    await waitFor(() =>
      expect(mockedConfirm).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: doc.id }),
    );
    await waitFor(() => expect(onDocumentsChanged).toHaveBeenCalledTimes(1));
  });

  test("an uploaded file offers no re-confirm button", () => {
    renderRow({ activeDocuments: [activeDocument({ status: "uploaded" })] });
    expect(screen.queryByRole("button", { name: "Erneut bestätigen" })).toBeNull();
  });

  test("upload progress is shown while uploading", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());

    const xhr = await latestXhr();
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });

    expect(await screen.findByText("50% hochgeladen")).toBeInTheDocument();
  });
});

describe("DocumentUploadRow — existing documents", () => {
  test("an existing uploaded document displays filename, status, and a download control", () => {
    renderRow({ activeDocuments: [activeDocument({ status: "uploaded" })] });

    expect(screen.getByText("passport.pdf")).toBeInTheDocument();
    expect(screen.getByText("Hochgeladen")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Herunterladen" })).toBeInTheDocument();
  });

  test.each([
    ["pending_upload", "Upload noch nicht bestätigt"],
    ["uploaded", "Hochgeladen"],
    ["verified", "Geprüft"],
    ["rejected", "Abgelehnt"],
  ])("status=%s renders the label %s", (status, label) => {
    renderRow({
      activeDocuments: [activeDocument({ status: status as ClientDocumentRecord["status"] })],
    });

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  test("a rejected document shows its rejection reason", () => {
    renderRow({
      activeDocuments: [
        activeDocument({ status: "rejected", rejectionReason: "Bild ist unleserlich." }),
      ],
    });

    expect(screen.getByText("Grund: Bild ist unleserlich.")).toBeInTheDocument();
  });

  test("the replace control calls the replacement flow, not the new-upload flow", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "replacement-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/replacement-doc-id.pdf?token=upload-token",
    });
    mockedConfirmReplacement.mockResolvedValue({ success: true });
    const doc = activeDocument({ status: "uploaded" });
    const { onDocumentsChanged } = renderRow({ activeDocuments: [doc] });

    const replaceInput = screen.getByLabelText(/^Dokument ersetzen$/);
    await user.upload(replaceInput, pdfFile("replacement.pdf"));

    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenCalledWith(
        RESUME_TOKEN_ID,
        expect.objectContaining({ replacedDocumentId: doc.id }),
      ),
    );

    await completeUploadSuccessfully();

    await waitFor(() =>
      expect(mockedConfirmReplacement).toHaveBeenCalledWith(RESUME_TOKEN_ID, {
        newDocumentId: "replacement-doc-id",
        replacedDocumentId: doc.id,
      }),
    );
    expect(mockedConfirm).not.toHaveBeenCalled();
    await waitFor(() => expect(onDocumentsChanged).toHaveBeenCalledTimes(1));
  });

  test("removing asks for confirmation and calls the supersede action when confirmed", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mockedSupersede.mockResolvedValue({ success: true });
    const doc = activeDocument({ status: "uploaded" });
    const { onDocumentsChanged } = renderRow({ activeDocuments: [doc] });

    await user.click(screen.getByRole("button", { name: "Entfernen" }));

    expect(window.confirm).toHaveBeenCalledWith("Möchten Sie diese Datei wirklich entfernen?");
    await waitFor(() =>
      expect(mockedSupersede).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: doc.id }),
    );
    await waitFor(() => expect(onDocumentsChanged).toHaveBeenCalledTimes(1));
  });

  test("cancelling the removal confirmation performs no action", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const doc = activeDocument({ status: "uploaded" });
    renderRow({ activeDocuments: [doc] });

    await user.click(screen.getByRole("button", { name: "Entfernen" }));

    expect(mockedSupersede).not.toHaveBeenCalled();
  });

  test("maxFiles enforcement hides the new-upload control once the limit is reached", () => {
    renderRow({
      requirement: requirement({ maxFiles: 1 }),
      activeDocuments: [activeDocument({ status: "uploaded" })],
    });

    expect(screen.queryByLabelText(/^Dokument auswählen$/)).not.toBeInTheDocument();
    // Replace remains available even at the limit — it doesn't add a
    // new file, it swaps the existing one.
    expect(screen.getByLabelText(/^Dokument ersetzen$/)).toBeInTheDocument();
  });

  test("submitted/read-only state hides upload, replace, and remove controls", () => {
    renderRow({ activeDocuments: [activeDocument({ status: "uploaded" })], readOnly: true });

    expect(screen.queryByLabelText(/^Dokument auswählen$/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Dokument ersetzen$/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Entfernen" })).not.toBeInTheDocument();
  });

  test("download remains available in read-only state where the status allows it", async () => {
    const user = userEvent.setup();
    const fakeTab = { close: vi.fn(), location: { assign: vi.fn() } };
    vi.spyOn(window, "open").mockReturnValue(fakeTab as unknown as Window);
    mockedDownload.mockResolvedValue({
      success: true,
      signedUrl: "https://storage.example.invalid/signed/passport.pdf",
    });
    const doc = activeDocument({ status: "verified" });
    renderRow({ activeDocuments: [doc], readOnly: true });

    await user.click(screen.getByRole("button", { name: "Herunterladen" }));

    await waitFor(() =>
      expect(mockedDownload).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: doc.id }),
    );
    await waitFor(() =>
      expect(fakeTab.location.assign).toHaveBeenCalledWith(
        "https://storage.example.invalid/signed/passport.pdf",
      ),
    );
  });
});

// Ampel status icons: a purely decorative (aria-hidden) accent placed
// beside the existing status text — never a replacement for it. Every
// assertion here checks both the icon's presence/color *and* that the
// existing text is still there, since the ticket's own requirement is
// "icon supports text, never replaces it".
describe("DocumentUploadRow — Ampel status icons", () => {
  function iconNextTo(text: string): SVGElement {
    const textNode = screen.getByText(text);
    const icon = textNode.parentElement?.querySelector("svg");
    if (!icon) throw new Error(`No icon found next to text "${text}"`);
    return icon;
  }

  test("a missing document (no active documents) shows a red icon alongside the existing text", () => {
    renderRow({ requirement: requirement(), activeDocuments: [] });

    const icon = iconNextTo("Noch nicht hochgeladen.");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-red-600");
  });

  test.each([
    ["uploaded", "Hochgeladen", "text-emerald-600"],
    ["verified", "Geprüft", "text-emerald-600"],
    ["rejected", "Abgelehnt", "text-red-600"],
    ["pending_upload", "Upload noch nicht bestätigt", "text-amber-600"],
  ])("status=%s shows an icon colored %s next to the existing text %s", (status, label, colorClass) => {
    renderRow({
      activeDocuments: [activeDocument({ status: status as ClientDocumentRecord["status"] })],
    });

    expect(screen.getByText(label)).toBeInTheDocument();
    const icon = iconNextTo(label);
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass(colorClass);
  });

  test("the icon is decorative — the status text remains the sole accessible label, never a redundant one", () => {
    renderRow({ activeDocuments: [activeDocument({ status: "uploaded" })] });

    // aria-hidden means the icon contributes nothing to the accessibility
    // tree — screen.getByText already proves the text itself is a plain,
    // unadorned accessible text node (not e.g. wrapped in its own
    // conflicting aria-label).
    const icon = iconNextTo("Hochgeladen");
    expect(icon.closest("[aria-label]")).toBeNull();
  });
});

describe("DocumentUploadRow — upload target", () => {
  // Regression: a production build made without NEXT_PUBLIC_SUPABASE_URL
  // shipped client code that read process.env at runtime, got undefined,
  // and rejected before any request was sent — every upload failed with no
  // trace in nginx or Storage. The URL now comes from the server.
  test("PUTs to the server-issued signed URL, without any NEXT_PUBLIC_SUPABASE_URL in the browser", async () => {
    const user = userEvent.setup();
    expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
    const uploadUrl =
      "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token";
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new-doc-id", uploadUrl });
    mockedConfirm.mockResolvedValue({ success: true });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    const xhr = await latestXhr();

    expect(xhr.method).toBe("PUT");
    expect(xhr.url).toBe(uploadUrl);
    expect(xhr.requestHeaders["x-upsert"]).toBe("false");
    xhr.onload?.();
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalled());
  });
});

describe("DocumentUploadRow — security and accessibility", () => {
  test("no storage path, applicant ID, or upload token ever appears in the DOM", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl:
        "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/11111111-1111-1111-1111-111111111111/future_required_document/new-doc-id.pdf?token=super-secret-upload-token",
    });
    mockedConfirm.mockResolvedValue({ success: true });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    await completeUploadSuccessfully();
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalled());

    expect(document.body.textContent).not.toMatch(/11111111-1111-1111-1111-111111111111/);
    expect(document.body.textContent).not.toMatch(/super-secret-upload-token/);
    expect(document.body.textContent).not.toMatch(/applicants\//);
  });

  test("controls are disabled while a row action is in flight", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let resolveSupersede!: (value: { success: true }) => void;
    mockedSupersede.mockImplementation(
      () => new Promise((resolve) => { resolveSupersede = resolve; }),
    );
    const doc = activeDocument({ status: "uploaded" });
    renderRow({ activeDocuments: [doc] });

    const removeButton = screen.getByRole("button", { name: "Entfernen" });
    await user.click(removeButton);

    await waitFor(() => expect(screen.getByRole("button", { name: "Herunterladen" })).toBeDisabled());
    expect(removeButton).toBeDisabled();

    resolveSupersede({ success: true });
    // The component itself never optimistically removes the row — it
    // only calls onDocumentsChanged() and waits for the parent to
    // re-render with fresh props (see documents-form.tsx's
    // handleDocumentsChanged/router.refresh()) — so the busy state
    // simply clears rather than the row disappearing on its own.
    await waitFor(() => expect(removeButton).not.toBeDisabled());
  });

  test("status/error messages use role=status and role=alert respectively", async () => {
    const user = userEvent.setup();
    mockedPrepare.mockResolvedValue({
      success: true,
      documentId: "new-doc-id",
      uploadUrl: "https://files.example.test/storage/v1/object/upload/sign/applicant-documents/applicants/x/future_required_document/new-doc-id.pdf?token=upload-token",
    });
    mockedConfirm.mockResolvedValue({ success: true });
    renderRow();

    await user.upload(screen.getByLabelText(/^Dokument auswählen$/), pdfFile());
    expect(await screen.findByRole("status")).toHaveTextContent("Wird hochgeladen");
    await completeUploadSuccessfully();
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalled());
  });
});
