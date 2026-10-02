// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LohnDocumentsSection } from "@/components/lohn/lohn-documents-section";
import {
  checkDocumentAction,
  rejectDocumentAction,
  requestDocumentDownloadAction,
  retryRejectionNotificationAction,
} from "@/app/lohn/(dashboard)/applicants/[applicantId]/actions";
import type { LohnReviewDocument } from "@/lib/lohn/review-service";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: refreshMock }) }));
vi.mock("@/app/lohn/(dashboard)/applicants/[applicantId]/actions", () => ({
  checkDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
  retryRejectionNotificationAction: vi.fn(),
}));
const mockedCheck = vi.mocked(checkDocumentAction);
const mockedReject = vi.mocked(rejectDocumentAction);
const mockedDownload = vi.mocked(requestDocumentDownloadAction);
const mockedRetry = vi.mocked(retryRejectionNotificationAction);

const BASE: LohnReviewDocument = {
  documentId: "doc-1",
  requirementId: "req-1",
  documentType: "residence_permit",
  status: "verified",
  isCurrent: true,
  originalFilename: "aufenthalt.pdf",
  uploadedAt: "2026-10-01T10:00:00Z",
  verifiedAt: "2026-10-01T11:00:00Z",
  rejectionReason: null,
  exportedAt: "2026-10-01T12:00:00Z",
  zvooveContactId: 55,
  zvooveContactDbId: 0,
  isAcknowledged: false,
  lohnDecision: null,
  lohnDecisionReason: null,
  lohnDecisionAt: null,
  lohnDecisionByName: null,
  notificationUnsent: false,
};

beforeEach(() => {
  refreshMock.mockReset();
  mockedCheck.mockReset();
  mockedReject.mockReset();
  mockedDownload.mockReset();
  mockedRetry.mockReset();
});

describe("LohnDocumentsSection", () => {
  test("an exported, Office-verified document can be opened, accepted or rejected, and shows its Zvoove reference", () => {
    render(<LohnDocumentsSection applicantId="a1" documents={[BASE]} />);
    expect(screen.getByRole("button", { name: "Öffnen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als geprüft markieren" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ablehnen" })).toBeInTheDocument();
    expect(screen.getByText(/Zvoove-Dokument 55\/0/)).toBeInTheDocument();
    expect(screen.getByText("Neu")).toBeInTheDocument();
  });

  test("a document that was not exported, or was already decided, offers no decision buttons", () => {
    const { rerender } = render(
      <LohnDocumentsSection applicantId="a1" documents={[{ ...BASE, exportedAt: null, zvooveContactId: null, zvooveContactDbId: null }]} />,
    );
    expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
    expect(screen.getByText("Noch nicht nach Zvoove exportiert")).toBeInTheDocument();

    rerender(<LohnDocumentsSection applicantId="a1" documents={[{ ...BASE, lohnDecision: "accepted", lohnDecisionByName: "Lena" }]} />);
    expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
    expect(screen.getByText(/Von Lohn geprüft \(Lena\)/)).toBeInTheDocument();
  });

  test("accepting calls the action and refreshes", async () => {
    mockedCheck.mockResolvedValue({ success: true });
    render(<LohnDocumentsSection applicantId="a1" documents={[BASE]} />);

    await userEvent.click(screen.getByRole("button", { name: "Als geprüft markieren" }));

    expect(mockedCheck).toHaveBeenCalledWith("a1", "doc-1");
    expect(await screen.findByText(/Von Lohn geprüft/)).toBeInTheDocument();
    expect(refreshMock).toHaveBeenCalled();
  });

  test("rejecting requires a reason: the submit button stays disabled until one is typed", async () => {
    render(<LohnDocumentsSection applicantId="a1" documents={[BASE]} />);
    await userEvent.click(screen.getByRole("button", { name: "Ablehnen" }));

    const dialog = screen.getByRole("dialog", { hidden: true });
    const submit = within(dialog).getByRole("button", { name: "Dokument ablehnen", hidden: true });
    expect(submit).toBeDisabled();

    await userEvent.type(within(dialog).getByLabelText(/Ablehnungsgrund/, { selector: "textarea" }), "   ");
    expect(submit).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Ablehnungsgrund/, { selector: "textarea" }), "Unleserlich");
    expect(submit).toBeEnabled();
    expect(mockedReject).not.toHaveBeenCalled();
  });

  test("a successful rejection shows Lohn's decision and the manual-removal hint, and keeps the Office status wording", async () => {
    mockedReject.mockResolvedValue({ success: true, notification: "sent", rejectionReason: "Unleserlich" });
    render(<LohnDocumentsSection applicantId="a1" documents={[BASE]} />);

    await userEvent.click(screen.getByRole("button", { name: "Ablehnen" }));
    const dialog = screen.getByRole("dialog", { hidden: true });
    await userEvent.type(within(dialog).getByLabelText(/Ablehnungsgrund/, { selector: "textarea" }), "Unleserlich");
    await userEvent.click(within(dialog).getByRole("button", { name: "Dokument ablehnen", hidden: true }));

    expect(mockedReject).toHaveBeenCalledWith("a1", "doc-1", "Unleserlich");
    expect(await screen.findByText(/Von Lohn abgelehnt.*Unleserlich/)).toBeInTheDocument();
    expect(screen.getByText(/muss dort nach dem\s+Export der korrigierten Datei manuell entfernt werden/)).toBeInTheDocument();
    expect(screen.getByText(/Von Office geprüft/)).toBeInTheDocument();
    expect(screen.getByText("E-Mail mit Nachreichungs-Link an die Bewerber:in gesendet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
  });

  test("a failed applicant email offers a retry", async () => {
    mockedRetry.mockResolvedValue({ success: true, notification: "sent" });
    render(
      <LohnDocumentsSection
        applicantId="a1"
        documents={[{ ...BASE, lohnDecision: "rejected", lohnDecisionReason: "Unleserlich", notificationUnsent: true }]}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "E-Mail erneut senden" }));

    expect(mockedRetry).toHaveBeenCalledWith("a1", "doc-1");
    expect(await screen.findByText("E-Mail mit Nachreichungs-Link an die Bewerber:in gesendet.")).toBeInTheDocument();
  });

  test("replaced versions that reached Zvoove are listed read-only with their reference and Lohn's reason", () => {
    render(
      <LohnDocumentsSection
        applicantId="a1"
        documents={[
          { ...BASE, documentId: "doc-2", isAcknowledged: false },
          { ...BASE, status: "superseded", isCurrent: false, lohnDecision: "rejected", lohnDecisionReason: "Unleserlich" },
        ]}
      />,
    );
    expect(screen.getByText("Ersetzte, bereits exportierte Versionen")).toBeInTheDocument();
    expect(screen.getByText(/Von Lohn abgelehnt: Unleserlich/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Ablehnen" })).toHaveLength(1);
  });

  test("empty state", () => {
    render(<LohnDocumentsSection applicantId="a1" documents={[]} />);
    expect(screen.getByText("Es liegen keine Dokumente vor.")).toBeInTheDocument();
  });
});
