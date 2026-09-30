// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ZvooveExportActions } from "@/components/office/zvoove-export-actions";
import type { OfficeZvooveExportResult, OfficeZvooveExportCode } from "@/lib/office/zvoove-export-service";

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const { exportApplicantToZvooveActionMock } = vi.hoisted(() => ({
  exportApplicantToZvooveActionMock: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  exportApplicantToZvooveAction: exportApplicantToZvooveActionMock,
}));

function result(partial: Partial<OfficeZvooveExportResult> & { code: OfficeZvooveExportCode }): OfficeZvooveExportResult {
  return { success: false, nextAction: "manual_review", ...partial };
}

beforeEach(() => {
  refreshMock.mockReset();
  exportApplicantToZvooveActionMock.mockReset();
});

describe("ZvooveExportActions — visibility", () => {
  test.each(["new", "missing_info_requested", "supplied", "exported"] as const)(
    "renders nothing for status %s",
    (status) => {
      const { container } = render(<ZvooveExportActions applicantId={APPLICANT_ID} status={status} />);
      expect(container).toBeEmptyDOMElement();
    },
  );

  test("renders nothing when status is null", () => {
    const { container } = render(<ZvooveExportActions applicantId={APPLICANT_ID} status={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders exactly the An zvoove übertragen button for export_ready", () => {
    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    expect(screen.getByRole("button", { name: "An zvoove übertragen" })).toBeInTheDocument();
  });
});

describe("ZvooveExportActions — invocation", () => {
  test("clicking calls the Server Action with exactly applicantId, no other argument", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ success: true, code: "exported", nextAction: "none" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    await waitFor(() => expect(exportApplicantToZvooveActionMock).toHaveBeenCalledTimes(1));
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledWith(APPLICANT_ID);
  });

  test("shows a loading label and disables the button while the request is in flight, preventing a repeated click", async () => {
    const user = userEvent.setup();
    let resolveAction!: (value: OfficeZvooveExportResult) => void;
    exportApplicantToZvooveActionMock.mockReturnValue(
      new Promise<OfficeZvooveExportResult>((resolve) => {
        resolveAction = resolve;
      }),
    );

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    expect(screen.getByRole("button", { name: "Wird an Zvoove übertragen…" })).toBeDisabled();

    resolveAction(result({ success: true, code: "already_current", nextAction: "none" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "An zvoove übertragen" })).not.toBeDisabled());

    // No automatic retry: exactly one call for the one click that happened.
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledTimes(1);
  });
});

describe("ZvooveExportActions — result presentation and refresh", () => {
  test("exported shows the success message and refreshes", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ success: true, code: "exported", nextAction: "none" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    expect(await screen.findByText("Der Bewerber wurde erfolgreich an Zvoove übertragen.")).toBeInTheDocument();
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("already_current shows its own success message and refreshes", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ success: true, code: "already_current", nextAction: "none" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    expect(await screen.findByText("Die Daten bei Zvoove sind bereits aktuell.")).toBeInTheDocument();
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("not_export_ready shows its message and refreshes (the page's own idea of the status is stale)", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ code: "not_export_ready", nextAction: "correct_data" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    expect(await screen.findByText(/nicht mehr exportbereit/)).toBeInTheDocument();
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test.each<[OfficeZvooveExportCode, string]>([
    ["not_authorized", "Diese Aktion ist nicht verfügbar"],
    ["invalid_request", "Ungültige Bewerber-ID"],
    ["concurrent_export", "Ein anderer Übertragungsvorgang läuft bereits"],
    ["export_unavailable", "Die Übertragung ist derzeit nicht möglich"],
    ["data_invalid", "Die Bewerberdaten konnten nicht übertragen werden"],
    ["identity_reconciliation_required", "konnte nicht eindeutig bestätigt werden"],
    ["write_uncertain", "Die Übertragung konnte nicht bestätigt werden"],
    ["write_unconfirmed", "möglicherweise bereits durchgeführt"],
    ["verification_failed", "stimmen jedoch nicht überein"],
    ["unexpected_error", "unerwarteter Fehler"],
  ])("code %s shows its own fixed message and does not refresh", async (code, expectedSubstring) => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ code, nextAction: "manual_review" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    expect(await screen.findByText(new RegExp(expectedSubstring))).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("finalization_uncertain shows the fixed uncertainty wording — never claims committed or rolled back — and refreshes", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(
      result({ success: true, code: "exported", nextAction: "none", warning: "finalization_uncertain" }),
    );

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    const message = await screen.findByText(/konnte jedoch nicht zuverlässig bestätigt werden/);
    expect(message).toBeInTheDocument();
    expect(message.textContent).not.toMatch(/erfolgreich/);
    expect(message.textContent).not.toMatch(/fehlgeschlagen/);
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
  });

  test("finalization_uncertain takes precedence over the underlying code's own message", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(
      result({ success: true, code: "already_current", nextAction: "none", warning: "finalization_uncertain" }),
    );

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    expect(await screen.findByText(/konnte jedoch nicht zuverlässig bestätigt werden/)).toBeInTheDocument();
    expect(screen.queryByText("Die Daten bei Zvoove sind bereits aktuell.")).not.toBeInTheDocument();
  });

  test("no raw internal detail (ExportErrorCode-style strings, ids) ever appears in the rendered message", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ code: "data_invalid", nextAction: "correct_data" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));
    await screen.findByText("Die Bewerberdaten konnten nicht übertragen werden. Bitte prüfen Sie die Angaben.");

    expect(document.body.textContent).not.toMatch(/zvoove_validation_failed|zvoove_mapping_failed|invalid_iban/);
    expect(document.body.textContent).not.toContain(APPLICANT_ID);
  });
});

describe("ZvooveExportActions — applicant transfer is independent of documents", () => {
  test("profile ok + documents need attention: two separate statements, applicant success is not presented as a failure, onExported fires", async () => {
    const user = userEvent.setup();
    const onExported = vi.fn();
    exportApplicantToZvooveActionMock.mockResolvedValue(
      result({
        success: true,
        code: "exported_documents_need_attention",
        nextAction: "manual_review",
        documentStates: [{ documentId: "doc-1", state: "reconciliation_required" }],
      }),
    );

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" onExported={onExported} />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    const success = await screen.findByText("Der Bewerber wurde erfolgreich an Zvoove übertragen.");
    expect(success).toHaveClass("text-emerald-700");
    const attention = screen.getByText(/Mindestens ein Dokument konnte nicht übertragen werden/);
    expect(attention).toHaveClass("text-orange-700");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onExported).toHaveBeenCalledTimes(1);
  });

  test.each<OfficeZvooveExportCode>(["exported", "already_current"])("%s calls onExported", async (code) => {
    const user = userEvent.setup();
    const onExported = vi.fn();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ success: true, code, nextAction: "none" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" onExported={onExported} />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));

    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1));
  });

  test("failures and an uncertain finalization never claim the applicant is exported", async () => {
    const user = userEvent.setup();
    const onExported = vi.fn();
    exportApplicantToZvooveActionMock
      .mockResolvedValueOnce(result({ code: "data_invalid", nextAction: "correct_data" }))
      .mockResolvedValueOnce(result({ success: true, code: "exported", nextAction: "none", warning: "finalization_uncertain" }));

    render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" onExported={onExported} />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));
    await screen.findByText(/nicht übertragen werden/);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));
    await screen.findByText(/konnte jedoch nicht zuverlässig bestätigt werden/);

    expect(onExported).not.toHaveBeenCalled();
  });

  test("the result message stays visible after the status has moved on to exported, while the button is gone", async () => {
    const user = userEvent.setup();
    exportApplicantToZvooveActionMock.mockResolvedValue(result({ success: true, code: "exported", nextAction: "none" }));

    const { rerender } = render(<ZvooveExportActions applicantId={APPLICANT_ID} status="export_ready" />);
    await user.click(screen.getByRole("button", { name: "An zvoove übertragen" }));
    await screen.findByText("Der Bewerber wurde erfolgreich an Zvoove übertragen.");

    rerender(<ZvooveExportActions applicantId={APPLICANT_ID} status="exported" />);

    expect(screen.getByText("Der Bewerber wurde erfolgreich an Zvoove übertragen.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "An zvoove übertragen" })).not.toBeInTheDocument();
  });
});
