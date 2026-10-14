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
  setDocumentSideAction,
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
  setDocumentSideAction: vi.fn(),
}));

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";

const mockedPrepare = vi.mocked(prepareDocumentUploadAction);
const mockedConfirm = vi.mocked(confirmDocumentUploadAction);
const mockedConfirmReplacement = vi.mocked(confirmDocumentReplacementAction);
vi.mocked(supersedeDocumentAction);
vi.mocked(createDocumentDownloadUrlAction);
const mockedSetSide = vi.mocked(setDocumentSideAction);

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
  mockedSetSide.mockReset();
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
])("%s — separate Vorderseite / Rückseite uploads", (type, label) => {
  test("a new applicant is asked for BOTH sides with clearly labeled controls", async () => {
    renderRow(type);
    await chooseNow();

    expect(screen.getByLabelText("Vorderseite hochladen")).toBeInTheDocument();
    expect(screen.getByLabelText("Rückseite hochladen")).toBeInTheDocument();
    expect(screen.getByText(/Vorderseite und Rückseite getrennt hochladen/)).toBeInTheDocument();
    expect(screen.queryByLabelText(new RegExp(`^${label} auswählen$`))).not.toBeInTheDocument();
  });

  test("each side is stored independently: the front upload names side=front, the back upload side=back, both for the SAME requirement", async () => {
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new", uploadUrl: "https://files.example.test/u?token=t" });
    mockedConfirm.mockResolvedValue({ success: true });
    renderRow(type);
    const user = await chooseNow();

    await user.upload(screen.getByLabelText("Vorderseite hochladen"), pdf("front.pdf"));
    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenLastCalledWith(RESUME_TOKEN_ID, expect.objectContaining({ requirementId: REQUIREMENT_ID, side: "front", replacedDocumentId: null })),
    );
    await completeUpload();
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledTimes(1));

    await user.upload(screen.getByLabelText("Rückseite hochladen"), pdf("back.pdf"));
    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenLastCalledWith(RESUME_TOKEN_ID, expect.objectContaining({ requirementId: REQUIREMENT_ID, side: "back", replacedDocumentId: null })),
    );
  });

  test("with the front already uploaded only the back is offered; the front shows its file and its own replace control", async () => {
    renderRow(type, [doc({ documentType: type, side: "front", originalFilename: "vorne.pdf" })]);
    await chooseNow();

    const front = screen.getByRole("region", { name: `${label} Vorderseite` });
    expect(within(front).getByText("vorne.pdf")).toBeInTheDocument();
    expect(within(front).getByLabelText("Vorderseite ersetzen")).toBeInTheDocument();
    expect(within(front).queryByLabelText("Vorderseite hochladen")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Rückseite hochladen")).toBeInTheDocument();
    expect(screen.getByText(/Bitte laden Sie nach Möglichkeit Vorder- und Rückseite hoch/)).toBeInTheDocument();
  });

  test("replacing one side replaces only that file and sends no new side (the database keeps the side)", async () => {
    mockedPrepare.mockResolvedValue({ success: true, documentId: "new", uploadUrl: "https://files.example.test/u?token=t" });
    mockedConfirmReplacement.mockResolvedValue({ success: true });
    renderRow(type, [
      doc({ id: "f-1", documentType: type, side: "front", originalFilename: "vorne.pdf" }),
      doc({ id: "b-1", documentType: type, side: "back", originalFilename: "hinten.pdf" }),
    ]);
    const user = await chooseNow();

    await user.upload(screen.getByLabelText("Rückseite ersetzen"), pdf("hinten-neu.pdf"));

    await waitFor(() =>
      expect(mockedPrepare).toHaveBeenCalledWith(RESUME_TOKEN_ID, expect.objectContaining({ replacedDocumentId: "b-1", side: null })),
    );
    await completeUpload();
    await waitFor(() => expect(mockedConfirmReplacement).toHaveBeenCalledWith(RESUME_TOKEN_ID, { newDocumentId: "new", replacedDocumentId: "b-1" }));
    expect(screen.getByText("vorne.pdf")).toBeInTheDocument();
  });

  test("when both sides exist, no further upload control is offered", async () => {
    renderRow(type, [doc({ id: "f-1", documentType: type, side: "front" }), doc({ id: "b-1", documentType: type, side: "back" })]);
    await chooseNow();

    expect(screen.queryByLabelText(/hochladen$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Bitte laden Sie nach Möglichkeit/)).not.toBeInTheDocument();
  });

  test("existing files without a side are preserved and shown as 'Frühere Datei ohne Seitenangabe', with their own replace/remove controls", async () => {
    renderRow(type, [doc({ id: "old-1", documentType: type, side: null, originalFilename: "alt.pdf" })]);
    await chooseNow();

    const legacy = screen.getByRole("region", { name: `${label} ohne Seitenangabe` });
    expect(within(legacy).getByText("alt.pdf")).toBeInTheDocument();
    expect(within(legacy).getByLabelText("Datei ersetzen")).toBeInTheDocument();
    expect(within(legacy).getByRole("button", { name: "Entfernen" })).toBeInTheDocument();
    // One of two slots is used by the older file; a side can still be added.
    expect(screen.getByLabelText("Vorderseite hochladen")).toBeInTheDocument();
  });

  test("two older files without a side fill both slots: no new side upload (existing applicants are not changed)", async () => {
    renderRow(type, [doc({ id: "o1", documentType: type }), doc({ id: "o2", documentType: type, uploadedAt: "2026-01-02T10:00:00.000Z" })]);
    await chooseNow();

    expect(screen.queryByLabelText(/hochladen$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Bitte laden Sie nach Möglichkeit/)).not.toBeInTheDocument();
  });

  test("a read-only applicant (submitted) gets no upload controls but still sees the sides", async () => {
    renderRow(type, [doc({ id: "f-1", documentType: type, side: "front", status: "verified", originalFilename: "vorne.pdf" })], true);

    expect(screen.getByText("vorne.pdf")).toBeInTheDocument();
    expect(screen.queryByLabelText(/hochladen$/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/ersetzen$/)).not.toBeInTheDocument();
  });

  test("a rejected side shows the reason and can be replaced on its own", async () => {
    renderRow(type, [doc({ id: "f-1", documentType: type, side: "front", status: "rejected", rejectionReason: "unleserlich" })]);
    await chooseNow();

    const front = screen.getByRole("region", { name: `${label} Vorderseite` });
    expect(within(front).getByText(/unleserlich/)).toBeInTheDocument();
    expect(within(front).getByLabelText("Vorderseite ersetzen")).toBeInTheDocument();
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

describe("existing unlabeled files (uploaded before sides existed)", () => {
  const LEGACY = (id: string, over: Partial<ClientDocumentRecord> = {}) => doc({ id, documentType: "residence_permit", side: null, originalFilename: `${id}.pdf`, ...over });

  test("an unlabeled file can be labeled as Vorderseite or Rückseite — a label only, nothing is re-uploaded", async () => {
    mockedSetSide.mockResolvedValue({ success: true });
    const { onDocumentsChanged } = renderRow("residence_permit", [LEGACY("alt")]);
    const user = await chooseNow();

    await user.click(screen.getByRole("button", { name: "Als Rückseite kennzeichnen" }));

    await waitFor(() => expect(mockedSetSide).toHaveBeenCalledWith(RESUME_TOKEN_ID, { documentId: "alt", side: "back" }));
    await waitFor(() => expect(onDocumentsChanged).toHaveBeenCalledTimes(1));
    expect(mockedPrepare).not.toHaveBeenCalled();
    expect(FakeXMLHttpRequest.instances).toHaveLength(0);
  });

  test("only free sides are offered: with the front taken, the unlabeled file can only become the Rückseite", async () => {
    renderRow("residence_permit", [LEGACY("alt"), doc({ id: "f", documentType: "residence_permit", side: "front" })]);
    await chooseNow();

    expect(screen.getByRole("button", { name: "Als Rückseite kennzeichnen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Als Vorderseite kennzeichnen" })).not.toBeInTheDocument();
  });

  test("two unlabeled files (both slots used) can each be labeled so both sides become manageable", async () => {
    renderRow("residence_permit", [LEGACY("a"), LEGACY("b", { uploadedAt: "2026-01-02T10:00:00.000Z" })]);
    await chooseNow();

    expect(screen.getAllByRole("button", { name: "Als Vorderseite kennzeichnen" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Als Rückseite kennzeichnen" })).toHaveLength(2);
  });

  test("a failed labeling shows the error on that file and changes nothing", async () => {
    mockedSetSide.mockResolvedValue({ success: false, error: "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut." });
    const { onDocumentsChanged } = renderRow("residence_permit", [LEGACY("alt")]);
    const user = await chooseNow();

    await user.click(screen.getByRole("button", { name: "Als Vorderseite kennzeichnen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler aufgetreten");
    expect(onDocumentsChanged).not.toHaveBeenCalled();
  });

  test("a file Office already verified cannot be labeled by the applicant", async () => {
    renderRow("residence_permit", [LEGACY("alt", { status: "verified" })]);
    await chooseNow();

    expect(screen.queryByRole("button", { name: /kennzeichnen$/ })).not.toBeInTheDocument();
  });

  test("a read-only applicant (submitted) cannot label", async () => {
    renderRow("residence_permit", [LEGACY("alt")], true);

    expect(screen.queryByRole("button", { name: /kennzeichnen$/ })).not.toBeInTheDocument();
  });

  test("one unlabeled file uses a slot: the hint explains that only one more file fits and how to make room", async () => {
    renderRow("residence_permit", [LEGACY("alt")]);
    await chooseNow();

    expect(screen.getByText(/nur noch Platz für eine weitere Datei/)).toBeInTheDocument();
    // The applicant can still add exactly the missing side.
    expect(screen.getByLabelText("Vorderseite hochladen")).toBeInTheDocument();
  });

  test("no hint when no unlabeled file occupies a slot", async () => {
    renderRow("residence_permit", [doc({ id: "f", documentType: "residence_permit", side: "front" })]);
    await chooseNow();

    expect(screen.queryByText(/nur noch Platz für eine weitere Datei/)).not.toBeInTheDocument();
  });
});
