// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MissingDocumentsRequestDialog } from "@/components/office/missing-documents-request-dialog";
import {
  previewMissingDocumentsRequestAction,
  sendMissingDocumentsRequestAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  previewMissingDocumentsRequestAction: vi.fn(),
  sendMissingDocumentsRequestAction: vi.fn(),
}));

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const mockedPreview = vi.mocked(previewMissingDocumentsRequestAction);
const mockedSend = vi.mocked(sendMissingDocumentsRequestAction);

const APPLICANT_ID = "33333333-3333-4333-8333-333333333333";

const MISSING_DOCUMENTS = [
  { requirementId: "req-university", documentType: "university_enrollment_certificate", label: "Immatrikulationsbescheinigung" },
  { requirementId: "req-infection", documentType: "infection_protection_instruction", label: "Infektionsschutzbelehrung" },
];

beforeEach(() => {
  mockedPreview.mockReset();
  mockedSend.mockReset();
  refreshMock.mockReset();
});

describe("MissingDocumentsRequestDialog", () => {
  test("renders the trigger button with the ticket's exact label", () => {
    render(<MissingDocumentsRequestDialog applicantId={APPLICANT_ID} />);
    expect(screen.getByRole("button", { name: "Nachreichung anfordern" })).toBeInTheDocument();
  });

  test("opening the dialog previews the current missing documents before anything is sent", async () => {
    const user = userEvent.setup();
    mockedPreview.mockResolvedValue({ success: true, missingDocuments: MISSING_DOCUMENTS });
    render(<MissingDocumentsRequestDialog applicantId={APPLICANT_ID} />);

    await user.click(screen.getByRole("button", { name: "Nachreichung anfordern" }));

    await waitFor(() => expect(screen.getByText("Immatrikulationsbescheinigung")).toBeInTheDocument());
    expect(screen.getByText("Infektionsschutzbelehrung")).toBeInTheDocument();
    expect(mockedPreview).toHaveBeenCalledWith(APPLICANT_ID);
    expect(mockedSend).not.toHaveBeenCalled();
  });

  test("a preview error (e.g. nothing currently missing) is shown, with no send option", async () => {
    const user = userEvent.setup();
    mockedPreview.mockResolvedValue({
      success: false,
      error: "Für diese:n Bewerber:in liegen derzeit keine erforderlichen Dokumente vor.",
    });
    render(<MissingDocumentsRequestDialog applicantId={APPLICANT_ID} />);

    await user.click(screen.getByRole("button", { name: "Nachreichung anfordern" }));

    expect(
      await screen.findByText("Für diese:n Bewerber:in liegen derzeit keine erforderlichen Dokumente vor."),
    ).toBeInTheDocument();
    // The outer trigger button always exists (it's what opened this
    // dialog) — scoped to the dialog's own content to confirm no confirm/
    // send option renders there when the preview itself failed.
    const dialog = document.querySelector("dialog")!;
    expect(within(dialog).queryByRole("button", { name: "Nachreichung anfordern" })).not.toBeInTheDocument();
  });

  test("confirming sends, and refreshes the page on success", async () => {
    const user = userEvent.setup();
    mockedPreview.mockResolvedValue({ success: true, missingDocuments: MISSING_DOCUMENTS });
    mockedSend.mockResolvedValue({ success: true, missingDocuments: MISSING_DOCUMENTS });
    render(<MissingDocumentsRequestDialog applicantId={APPLICANT_ID} />);

    await user.click(screen.getByRole("button", { name: "Nachreichung anfordern" }));
    await screen.findByText("Immatrikulationsbescheinigung");

    const dialog = document.querySelector("dialog")!;
    await user.click(within(dialog).getByRole("button", { name: "Nachreichung anfordern" }));

    expect(mockedSend).toHaveBeenCalledWith(APPLICANT_ID);
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText("Die Nachreichung wurde angefordert. Die versendete E-Mail erscheint im Kommunikationsverlauf."),
    ).toBeInTheDocument();
  });

  test("a failed send shows the error and does not refresh", async () => {
    const user = userEvent.setup();
    mockedPreview.mockResolvedValue({ success: true, missingDocuments: MISSING_DOCUMENTS });
    mockedSend.mockResolvedValue({ success: false, error: "Sendefehler" });
    render(<MissingDocumentsRequestDialog applicantId={APPLICANT_ID} />);

    await user.click(screen.getByRole("button", { name: "Nachreichung anfordern" }));
    await screen.findByText("Immatrikulationsbescheinigung");

    const dialog = document.querySelector("dialog")!;
    await user.click(within(dialog).getByRole("button", { name: "Nachreichung anfordern" }));

    expect(await screen.findByText("Sendefehler")).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("cancelling closes the dialog without sending", async () => {
    const user = userEvent.setup();
    mockedPreview.mockResolvedValue({ success: true, missingDocuments: MISSING_DOCUMENTS });
    render(<MissingDocumentsRequestDialog applicantId={APPLICANT_ID} />);

    await user.click(screen.getByRole("button", { name: "Nachreichung anfordern" }));
    await screen.findByText("Immatrikulationsbescheinigung");

    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(mockedSend).not.toHaveBeenCalled();
  });
});
