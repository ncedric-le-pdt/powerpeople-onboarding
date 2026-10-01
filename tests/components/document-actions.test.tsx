// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DocumentActions } from "@/components/office/document-actions";
import {
  rejectDocumentAction,
  requestDocumentDownloadAction,
  retryRejectionNotificationAction,
  verifyDocumentAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  verifyDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
  retryRejectionNotificationAction: vi.fn(),
}));

const mockedVerify = vi.mocked(verifyDocumentAction);
const mockedReject = vi.mocked(rejectDocumentAction);
const mockedDownload = vi.mocked(requestDocumentDownloadAction);
const mockedRetry = vi.mocked(retryRejectionNotificationAction);

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";
const DOCUMENT_ID = "88888888-8888-8888-8888-888888888888";

describe("DocumentActions", () => {
  beforeEach(() => {
    refreshMock.mockReset();
    mockedVerify.mockReset();
    mockedReject.mockReset();
    mockedDownload.mockReset();
    mockedRetry.mockReset();
  });

  test("renders nothing when there is no document yet", () => {
    const { container } = render(
      <DocumentActions applicantId={APPLICANT_ID} documentId={null} status={null} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  test("a pending_upload document offers no actions at all", () => {
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="pending_upload" />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  test("an uploaded document offers Öffnen, Als geprüft markieren, and Ablehnen", () => {
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als geprüft markieren" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ablehnen" })).toBeInTheDocument();
  });

  test.each(["verified", "rejected", "superseded"] as const)(
    "a %s document offers only Öffnen",
    (status) => {
      render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status={status} />);
      expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Als geprüft markieren" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
    },
  );

  test("clicking Öffnen opens a blank tab synchronously, then navigates it to the signed URL once ready", async () => {
    const user = userEvent.setup();
    mockedDownload.mockResolvedValue({ success: true, signedUrl: "https://example.invalid/signed" });
    // A real, settable `location` — matches how window.open's return
    // value behaves in a real browser, unlike a bare mock object.
    const fakePopup = { location: { href: "" }, opener: {} } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(fakePopup);

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Öffnen" }));

    expect(mockedDownload).toHaveBeenCalledWith(APPLICANT_ID, DOCUMENT_ID);
    // Opened with an empty URL first (synchronously, before the async
    // Server Action call) — see document-actions.tsx's own comment for
    // why this two-step open-then-navigate is required to avoid the
    // popup being silently blocked. Deliberately no "noopener"/
    // "noreferrer" feature string: real Chromium returns null from
    // window.open() when either is set, which broke this exact flow —
    // window.opener is severed manually instead (see fakePopup.opener
    // assertion below).
    expect(openSpy).toHaveBeenCalledWith("", "_blank");
    expect(fakePopup.opener).toBeNull();
    expect(fakePopup.location.href).toBe("https://example.invalid/signed");
    openSpy.mockRestore();
  });

  test("a failed download closes the already-opened blank tab rather than leaving it stranded", async () => {
    const user = userEvent.setup();
    mockedDownload.mockResolvedValue({ success: false, error: "Fehler." });
    const closeMock = vi.fn();
    const fakePopup = { location: { href: "" }, close: closeMock } as unknown as Window;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(fakePopup);

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Öffnen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(closeMock).toHaveBeenCalledTimes(1);
    openSpy.mockRestore();
  });

  test("a failed download shows a generic error via role=alert, never raw details", async () => {
    const user = userEvent.setup();
    mockedDownload.mockResolvedValue({ success: false, error: "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut." });

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Öffnen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.",
    );
  });

  test("clicking Als geprüft markieren verifies the document and refreshes on success", async () => {
    const user = userEvent.setup();
    mockedVerify.mockResolvedValue({ success: true, document: { status: "verified", rejectionReason: null } });

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));

    expect(mockedVerify).toHaveBeenCalledWith(APPLICANT_ID, DOCUMENT_ID);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("a failed verify shows an error and does not refresh", async () => {
    const user = userEvent.setup();
    mockedVerify.mockResolvedValue({ success: false, error: "Fehler." });

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("clicking Ablehnen opens the reject dialog", async () => {
    const user = userEvent.setup();
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);

    await user.click(screen.getByRole("button", { name: "Ablehnen" }));

    expect(screen.getByRole("heading", { name: "Dokument ablehnen" })).toBeInTheDocument();
  });

  test("submitting the reject dialog with a reason rejects the document, closes the dialog, and refreshes", async () => {
    const user = userEvent.setup();
    mockedReject.mockResolvedValue({ success: true, document: { status: "rejected", rejectionReason: "Bild ist unscharf" }, notification: "sent" });

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "Bild ist unscharf");
    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));

    expect(mockedReject).toHaveBeenCalledWith(APPLICANT_ID, DOCUMENT_ID, "Bild ist unscharf");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Dokument ablehnen" })).not.toBeInTheDocument();
  });

  test("a failed rejection keeps the dialog open and shows the error inside it", async () => {
    const user = userEvent.setup();
    mockedReject.mockResolvedValue({ success: false, error: "Ablehnung fehlgeschlagen." });

    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);
    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "Bild ist unscharf");
    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Ablehnung fehlgeschlagen.");
    expect(screen.getByRole("heading", { name: "Dokument ablehnen" })).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("cancelling the reject dialog closes it without calling the reject action", async () => {
    const user = userEvent.setup();
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);

    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(screen.queryByRole("heading", { name: "Dokument ablehnen" })).not.toBeInTheDocument();
    expect(mockedReject).not.toHaveBeenCalled();
  });

  test("the reject submit button is disabled until a reason is entered", async () => {
    const user = userEvent.setup();
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />);

    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    expect(screen.getByRole("button", { name: "Dokument ablehnen" })).toBeDisabled();

    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "x");
    expect(screen.getByRole("button", { name: "Dokument ablehnen" })).toBeEnabled();
  });
  test("a successful verify hands the returned state to onReviewed; a failed one does not", async () => {
    const user = userEvent.setup();
    const onReviewed = vi.fn();
    mockedVerify.mockResolvedValueOnce({ success: false, error: "Fehler." });
    mockedVerify.mockResolvedValueOnce({ success: true, document: { status: "verified", rejectionReason: null } });
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" onReviewed={onReviewed} />);

    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(onReviewed).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));
    expect(onReviewed).toHaveBeenCalledTimes(1);
    expect(onReviewed).toHaveBeenCalledWith({ status: "verified", rejectionReason: null });
    expect(mockedVerify).toHaveBeenCalledTimes(2);
  });

  test("a successful reject hands the returned state to onReviewed; a failed one does not", async () => {
    const user = userEvent.setup();
    const onReviewed = vi.fn();
    mockedReject.mockResolvedValueOnce({ success: false, error: "Ablehnung fehlgeschlagen." });
    mockedReject.mockResolvedValueOnce({ success: true, document: { status: "rejected", rejectionReason: "Bild ist unscharf" }, notification: "sent" });
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" onReviewed={onReviewed} />);

    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "Bild ist unscharf");
    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Ablehnung fehlgeschlagen.");
    expect(onReviewed).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));
    expect(onReviewed).toHaveBeenCalledTimes(1);
    expect(onReviewed).toHaveBeenCalledWith({ status: "rejected", rejectionReason: "Bild ist unscharf" });
  });

  async function rejectWith(notification: "sent" | "failed" | "already_handled" | "not_applicable") {
    const user = userEvent.setup();
    mockedReject.mockResolvedValue({
      success: true,
      document: { status: "rejected", rejectionReason: "Bild ist unscharf" },
      notification,
    });
    const view = render(
      <DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="uploaded" />,
    );
    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "Bild ist unscharf");
    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));
    return { user, view };
  }

  test("after a rejection whose email failed, the failure is shown with a retry (the rejection itself is not undone)", async () => {
    const { view } = await rejectWith("failed");
    // The parent row re-renders the document as rejected once the action result is applied.
    view.rerender(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="rejected" />);

    expect(await screen.findByText(/E-Mail an die Bewerber:in konnte nicht gesendet werden/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "E-Mail erneut senden" })).toBeInTheDocument();
  });

  test("after a rejection whose email was sent, a confirmation is shown and no retry is offered", async () => {
    const { view } = await rejectWith("sent");
    view.rerender(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="rejected" />);

    expect(await screen.findByText(/E-Mail mit Nachreichungs-Link an die Bewerber:in gesendet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "E-Mail erneut senden" })).not.toBeInTheDocument();
  });

  test("a rejected document flagged unsent by the server offers the retry; a successful retry clears it", async () => {
    const user = userEvent.setup();
    mockedRetry.mockResolvedValue({ success: true, notification: "sent" });
    render(
      <DocumentActions
        applicantId={APPLICANT_ID}
        documentId={DOCUMENT_ID}
        status="rejected"
        notificationUnsent
      />,
    );

    await user.click(screen.getByRole("button", { name: "E-Mail erneut senden" }));

    expect(mockedRetry).toHaveBeenCalledTimes(1);
    expect(mockedRetry).toHaveBeenCalledWith(APPLICANT_ID, DOCUMENT_ID);
    expect(screen.queryByRole("button", { name: "E-Mail erneut senden" })).not.toBeInTheDocument();
    expect(await screen.findByText(/gesendet/)).toBeInTheDocument();
  });

  test("a retry that fails again keeps the retry available", async () => {
    const user = userEvent.setup();
    mockedRetry.mockResolvedValue({ success: true, notification: "failed" });
    render(
      <DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="rejected" notificationUnsent />,
    );

    await user.click(screen.getByRole("button", { name: "E-Mail erneut senden" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("erneut nicht gesendet werden");
    expect(screen.getByRole("button", { name: "E-Mail erneut senden" })).toBeInTheDocument();
  });

  test("a rejected document whose email is not flagged offers no retry", () => {
    render(<DocumentActions applicantId={APPLICANT_ID} documentId={DOCUMENT_ID} status="rejected" />);
    expect(screen.queryByRole("button", { name: "E-Mail erneut senden" })).not.toBeInTheDocument();
  });
});
