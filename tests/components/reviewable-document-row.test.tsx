// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReviewableDocumentRow } from "@/components/office/reviewable-document-row";
import { rejectDocumentAction, verifyDocumentAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";

// router.refresh() is a no-op here on purpose: the row must become
// correct from the action result alone, never from a refresh.
const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  verifyDocumentAction: vi.fn(),
  rejectDocumentAction: vi.fn(),
  requestDocumentDownloadAction: vi.fn(),
}));

const mockedVerify = vi.mocked(verifyDocumentAction);
const mockedReject = vi.mocked(rejectDocumentAction);

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const UPLOADED: OfficeApplicantDocumentItem = {
  requirementId: "req-1",
  documentType: "university_enrollment_certificate",
  isRequired: false,
  documentId: "88888888-8888-8888-8888-888888888888",
  status: "uploaded",
  originalFilename: "immatrikulation.png",
  uploadedAt: "2026-09-30T10:00:00Z",
  rejectionReason: null,
};

function renderRow(document: OfficeApplicantDocumentItem) {
  return render(
    <table>
      <tbody>
        <ReviewableDocumentRow applicantId={APPLICANT_ID} document={document} columnCount={5} />
      </tbody>
    </table>,
  );
}

function statusRow() {
  return screen.getAllByRole("row")[0];
}

beforeEach(() => {
  refreshMock.mockReset();
  mockedVerify.mockReset();
  mockedReject.mockReset();
});

describe("ReviewableDocumentRow", () => {
  test("verify: the returned state is shown immediately and the review buttons disappear, without the refresh applying", async () => {
    const user = userEvent.setup();
    mockedVerify.mockResolvedValue({ success: true, document: { status: "verified", rejectionReason: null } });
    renderRow(UPLOADED);
    expect(within(statusRow()).getByText("Hochgeladen")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));

    expect(await within(statusRow()).findByText("Geprüft")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Als geprüft markieren" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ablehnen" })).not.toBeInTheDocument();
    expect(mockedVerify).toHaveBeenCalledTimes(1);
    // Still requested for secondary page content, but not relied upon.
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("reject: status and the returned rejection reason are shown immediately", async () => {
    const user = userEvent.setup();
    mockedReject.mockResolvedValue({ success: true, document: { status: "rejected", rejectionReason: "Dokument ist unleserlich" }, notification: "sent" });
    renderRow(UPLOADED);

    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "  Dokument ist unleserlich  ");
    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));

    expect(await within(statusRow()).findByText("Abgelehnt")).toBeInTheDocument();
    expect(screen.getByText("Ablehnungsgrund:", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("Dokument ist unleserlich")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Als geprüft markieren" })).not.toBeInTheDocument();
    expect(mockedReject).toHaveBeenCalledTimes(1);
  });

  test("a failed verify keeps the previous status and controls and shows the existing error", async () => {
    const user = userEvent.setup();
    mockedVerify.mockResolvedValue({ success: false, error: "Die Aktion konnte nicht durchgeführt werden." });
    renderRow(UPLOADED);

    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Die Aktion konnte nicht durchgeführt werden.");
    expect(within(statusRow()).getByText("Hochgeladen")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als geprüft markieren" })).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("a failed reject keeps the previous status, shows no reason row, and keeps the dialog error", async () => {
    const user = userEvent.setup();
    mockedReject.mockResolvedValue({ success: false, error: "Ablehnung fehlgeschlagen." });
    renderRow(UPLOADED);

    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await user.type(screen.getByLabelText(/Ablehnungsgrund/), "unleserlich");
    await user.click(screen.getByRole("button", { name: "Dokument ablehnen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Ablehnung fehlgeschlagen.");
    expect(within(statusRow()).getByText("Hochgeladen")).toBeInTheDocument();
    expect(screen.queryByText("Ablehnungsgrund:", { exact: false })).not.toBeInTheDocument();
  });

  test("newer server data wins over the returned state once it arrives", async () => {
    const user = userEvent.setup();
    mockedVerify.mockResolvedValue({ success: true, document: { status: "verified", rejectionReason: null } });
    const { rerender } = renderRow(UPLOADED);
    await user.click(screen.getByRole("button", { name: "Als geprüft markieren" }));
    expect(await within(statusRow()).findByText("Geprüft")).toBeInTheDocument();

    // e.g. the refresh finally applies, or the document changed meanwhile.
    rerender(
      <table>
        <tbody>
          <ReviewableDocumentRow
            applicantId={APPLICANT_ID}
            document={{ ...UPLOADED, status: "rejected", rejectionReason: "vom Server" }}
            columnCount={5}
          />
        </tbody>
      </table>,
    );
    expect(within(statusRow()).getByText("Abgelehnt")).toBeInTheDocument();
    expect(screen.getByText("vom Server")).toBeInTheDocument();
  });
});
