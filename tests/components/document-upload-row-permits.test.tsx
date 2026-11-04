// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import {
  prepareDocumentUploadAction,
  confirmDocumentUploadAction,
  confirmDocumentReplacementAction,
  supersedeDocumentAction,
  createDocumentDownloadUrlAction,
} from "@/app/onboarding/[resumeTokenId]/documents/actions";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";
import { MAX_DOCUMENT_FILE_SIZE_BYTES } from "@/lib/onboarding/document-limits";

vi.mock("@/app/onboarding/[resumeTokenId]/documents/actions", () => ({
  prepareDocumentUploadAction: vi.fn(),
  confirmDocumentUploadAction: vi.fn(),
  confirmDocumentReplacementAction: vi.fn(),
  supersedeDocumentAction: vi.fn(),
  createDocumentDownloadUrlAction: vi.fn(),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";

const mockedPrepare = vi.mocked(prepareDocumentUploadAction);
const mockedConfirm = vi.mocked(confirmDocumentUploadAction);
const mockedConfirmReplacement = vi.mocked(confirmDocumentReplacementAction);
vi.mocked(supersedeDocumentAction);
vi.mocked(createDocumentDownloadUrlAction);

const RESUME_TOKEN_ID = "66666666-6666-4666-8666-666666666666";
const REQUIREMENT_ID = "11111111-aaaa-4aaa-8aaa-111111111111";

class FakeXMLHttpRequest {
  static instances: FakeXMLHttpRequest[] = [];
  status = 200;
  upload = { onprogress: null as unknown };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  open() {
    FakeXMLHttpRequest.instances.push(this);
  }
  setRequestHeader() {}
  send() {}
}

async function completeUpload() {
  await waitFor(() => expect(FakeXMLHttpRequest.instances.length).toBeGreaterThan(0));
  const xhr = FakeXMLHttpRequest.instances[FakeXMLHttpRequest.instances.length - 1];
  xhr.status = 200;
  xhr.onload?.();
}

beforeEach(() => {
  FakeXMLHttpRequest.instances = [];
  vi.stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
  mockedPrepare.mockReset();
  mockedConfirm.mockReset();
  mockedConfirmReplacement.mockReset();
});

function requirement(documentType: string, overrides: Partial<DocumentRequirementRecord> = {}): DocumentRequirementRecord {
  return {
    id: REQUIREMENT_ID,
    documentType,
    isRequired: false,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: 2,
    openForPostSubmissionReupload: false,
    ...overrides,
  };
}

function doc(overrides: Partial<ClientDocumentRecord> = {}): ClientDocumentRecord {
  return {
    id: "22222222-bbbb-4bbb-8bbb-222222222222",
    requirementId: REQUIREMENT_ID,
    documentType: "residence_permit",
    originalFilename: "scan.pdf",
    mimeType: "application/pdf",
    fileSize: 1024,
    status: "uploaded",
    uploadedAt: "2026-01-01T10:00:00.000Z",
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    side: null,
    ...overrides,
  };
}

function renderRow(type: string, activeDocuments: ClientDocumentRecord[] = [], readOnly = false) {
  const onDocumentsChanged = vi.fn();
  render(
    <DocumentUploadRow
      resumeTokenId={RESUME_TOKEN_ID}
      requirement={requirement(type)}
      activeDocuments={activeDocuments}
      onDocumentsChanged={onDocumentsChanged}
      readOnly={readOnly}
    />,
  );
  return { onDocumentsChanged };
}

function pdf(name = "x.pdf") {
  return new File(["%PDF-1.4"], name, { type: "application/pdf" });
}

async function chooseNow() {
  const user = userEvent.setup();
  const button = screen.queryByRole("button", { name: "Jetzt hochladen" });
  if (button) await user.click(button);
  return user;
}

describe.each([
  ["residence_permit", "Aufenthaltstitel"],
  ["work_permit", "Arbeitserlaubnis"],
])("%s — up to two files, no side labels asked for", (type, label) => {
  test("a new applicant gets one plain upload control, no Vorderseite/Rückseite slots", async () => {
    renderRow(type);
    await chooseNow();

    expect(screen.getByLabelText(`${label} auswählen`)).toBeInTheDocument();
    expect(screen.queryByLabelText("Vorderseite hochladen")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Rückseite hochladen")).not.toBeInTheDocument();
    expect(screen.getByText(/Maximal 2 Dateien/)).toBeInTheDocument();
  });

  test("an upload sends no side", async () => {
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new", uploadUrl: "https://files.example.test/u?token=t" });
    mockedConfirm.mockResolvedValue({ success: true });
    renderRow(type);
    const user = await chooseNow();

    await user.upload(screen.getByLabelText(`${label} auswählen`), pdf("scan.pdf"));

    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenLastCalledWith(RESUME_TOKEN_ID, expect.objectContaining({ requirementId: REQUIREMENT_ID, side: null, replacedDocumentId: null })),
    );
  });

  test("with one file uploaded a second one can still be added", async () => {
    renderRow(type, [doc({ documentType: type, originalFilename: "eins.pdf" })]);
    await chooseNow();

    expect(screen.getByText("eins.pdf")).toBeInTheDocument();
    expect(screen.getByLabelText(`${label} auswählen`)).toBeInTheDocument();
  });

  test("with two files uploaded no further upload control is offered", async () => {
    renderRow(type, [doc({ id: "a", documentType: type }), doc({ id: "b", documentType: type, uploadedAt: "2026-01-02T10:00:00.000Z" })]);
    await chooseNow();

    expect(screen.queryByLabelText(`${label} auswählen`)).not.toBeInTheDocument();
  });

  test("a file uploaded earlier with a side keeps showing it; the side is only a label", async () => {
    renderRow(type, [doc({ id: "f-1", documentType: type, side: "front", originalFilename: "vorne.pdf" })]);
    await chooseNow();

    expect(screen.getByText("vorne.pdf")).toBeInTheDocument();
    expect(screen.getByText("Vorderseite")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /kennzeichnen$/ })).not.toBeInTheDocument();
  });

  test("replacing a file replaces only that file", async () => {
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new", uploadUrl: "https://files.example.test/u?token=t" });
    mockedConfirmReplacement.mockResolvedValue({ success: true });
    renderRow(type, [
      doc({ id: "f-1", documentType: type, side: "front", originalFilename: "vorne.pdf" }),
      doc({ id: "b-1", documentType: type, originalFilename: "hinten.pdf" }),
    ]);
    const user = await chooseNow();

    await user.upload(screen.getAllByLabelText(`${label} ersetzen`)[1], pdf("hinten-neu.pdf"));

    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenCalledWith(RESUME_TOKEN_ID, expect.objectContaining({ replacedDocumentId: "b-1", side: null })),
    );
    await completeUpload();
    await waitFor(() => expect(mockedConfirmReplacement).toHaveBeenCalledWith(RESUME_TOKEN_ID, { newDocumentId: "new", replacedDocumentId: "b-1" }));
    expect(screen.getByText("vorne.pdf")).toBeInTheDocument();
  });

  test("a read-only applicant (submitted) gets no upload controls but still sees the files", async () => {
    renderRow(type, [doc({ id: "f-1", documentType: type, status: "verified", originalFilename: "vorne.pdf" })], true);

    expect(screen.getByText("vorne.pdf")).toBeInTheDocument();
    expect(screen.queryByLabelText(/auswählen$/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/ersetzen$/)).not.toBeInTheDocument();
  });

  test("a rejected file shows the reason and can be replaced", async () => {
    renderRow(type, [doc({ id: "f-1", documentType: type, status: "rejected", rejectionReason: "unleserlich" })]);
    await chooseNow();

    expect(screen.getByText(/unleserlich/)).toBeInTheDocument();
    expect(screen.getByLabelText(`${label} ersetzen`)).toBeInTheDocument();
  });
});

describe("other document types are unchanged (no sides)", () => {
  test.each(["school_certificate", "university_enrollment_certificate", "infection_protection_instruction"])("%s keeps the single upload control", async (type) => {
    renderRow(type, [], false);
    await chooseNow();

    expect(screen.queryByLabelText("Vorderseite hochladen")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/auswählen$/)).toBeInTheDocument();
  });
});

describe("file-size information and warnings (PowerPeople's own limit only)", () => {
  test("accepted formats and the maximum size are shown BEFORE a file is chosen", () => {
    renderRow("school_certificate");

    expect(screen.getByText("Erlaubt: PDF, JPG oder PNG, höchstens 10 MB.")).toBeInTheDocument();
  });

  test("the displayed limit equals the technical limit (10 MB = 10,485,760 bytes)", () => {
    expect(MAX_DOCUMENT_FILE_SIZE_BYTES).toBe(10_485_760);
  });

  test("an oversized file is refused with its actual size, the limit, compression steps and the warning about online tools — nothing is uploaded", async () => {
    renderRow("school_certificate");
    await chooseNow();
    const user = userEvent.setup();
    const big = pdf("gross.pdf");
    Object.defineProperty(big, "size", { value: 13_000_000 });

    await user.upload(screen.getByLabelText(/auswählen$/), big);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Ihre Datei hat 12,4 MB");
    expect(alert).toHaveTextContent("höchstens 10 MB (10.485.760 Bytes)");
    expect(screen.getByText("So machen Sie die Datei kleiner:")).toBeInTheDocument();
    expect(screen.getByText(/Dateigröße reduzieren/)).toBeInTheDocument();
    expect(screen.getByText(/nicht auf unbekannte Online-Seiten/)).toBeInTheDocument();
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(FakeXMLHttpRequest.instances).toHaveLength(0);
  });

  test("a file of exactly the limit is accepted (boundary)", async () => {
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new", uploadUrl: "https://files.example.test/u?token=t" });
    renderRow("school_certificate");
    await chooseNow();
    const user = userEvent.setup();
    const exact = pdf("genau.pdf");
    Object.defineProperty(exact, "size", { value: MAX_DOCUMENT_FILE_SIZE_BYTES });

    await user.upload(screen.getByLabelText(/auswählen$/), exact);

    await waitFor(() => expect(mockedPrepare).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("So machen Sie die Datei kleiner:")).not.toBeInTheDocument();
  });

  test("a file 1 byte over the limit is refused", async () => {
    renderRow("school_certificate");
    await chooseNow();
    const user = userEvent.setup();
    const over = pdf("knapp.pdf");
    Object.defineProperty(over, "size", { value: MAX_DOCUMENT_FILE_SIZE_BYTES + 1 });

    await user.upload(screen.getByLabelText(/auswählen$/), over);

    expect(await screen.findByRole("alert")).toHaveTextContent("zu groß");
    expect(mockedPrepare).not.toHaveBeenCalled();
  });

  test("the compression help disappears again once a valid file is chosen", async () => {
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new", uploadUrl: "https://files.example.test/u?token=t" });
    renderRow("school_certificate");
    await chooseNow();
    const user = userEvent.setup();
    const big = pdf("gross.pdf");
    Object.defineProperty(big, "size", { value: 13_000_000 });
    await user.upload(screen.getByLabelText(/auswählen$/), big);
    await screen.findByText("So machen Sie die Datei kleiner:");

    await user.upload(screen.getByLabelText(/auswählen$/), pdf("klein.pdf"));

    await waitFor(() => expect(screen.queryByText("So machen Sie die Datei kleiner:")).not.toBeInTheDocument());
  });

  test("no Zvoove size limit is mentioned anywhere", () => {
    const { container } = render(
      <DocumentUploadRow
        resumeTokenId={RESUME_TOKEN_ID}
        requirement={requirement("residence_permit")}
        activeDocuments={[]}
        onDocumentsChanged={() => {}}
        readOnly={false}
      />,
    );
    expect(container.textContent).not.toMatch(/zvoove/i);
  });
});
