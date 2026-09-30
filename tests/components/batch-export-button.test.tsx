// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BatchExportButton, type BatchExportSelection } from "@/components/office/batch-export-button";

const ANNA: BatchExportSelection = { applicantId: "11111111-1111-1111-1111-111111111111", displayName: "Anna Muster" };
const BERND: BatchExportSelection = { applicantId: "22222222-2222-2222-2222-222222222222", displayName: "Bernd Zwei" };
const CLARA: BatchExportSelection = { applicantId: "33333333-3333-3333-3333-333333333333", displayName: "Clara Drei" };

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

const { exportApplicantsToZvooveActionMock } = vi.hoisted(() => ({
  exportApplicantsToZvooveActionMock: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/actions", () => ({
  exportApplicantsToZvooveAction: exportApplicantsToZvooveActionMock,
}));
// Reached only through the shared result wording in zvoove-export-actions.tsx.
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  exportApplicantToZvooveAction: vi.fn(),
}));

const fetchMock = vi.fn();
const createObjectUrlMock = vi.fn(() => "blob:mock-url");

const EXPORTED = { success: true, code: "exported", nextAction: "none" } as const;

function resultList() {
  return screen.getByRole("list", { name: "Ergebnis der zvoove-Übertragung" });
}

describe("BatchExportButton — zvoove bulk transfer", () => {
  beforeEach(() => {
    refreshMock.mockReset();
    exportApplicantsToZvooveActionMock.mockReset();
    fetchMock.mockReset();
    createObjectUrlMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", { ...URL, createObjectURL: createObjectUrlMock, revokeObjectURL: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("is disabled and shows a zero count when nothing is selected", () => {
    render(<BatchExportButton selectedApplicants={[]} />);
    expect(screen.getByRole("button", { name: "0 Bewerber an zvoove übertragen" })).toBeDisabled();
  });

  test("shows the selected count and that the action transfers to zvoove", () => {
    render(<BatchExportButton selectedApplicants={[ANNA, BERND]} />);
    expect(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" })).toBeEnabled();
  });

  test("clicking sends only the selected ids to the Server Action — no document download", async () => {
    const user = userEvent.setup();
    exportApplicantsToZvooveActionMock.mockResolvedValue({
      status: "completed",
      items: [
        { applicantId: ANNA.applicantId, result: EXPORTED },
        { applicantId: BERND.applicantId, result: EXPORTED },
      ],
    });

    render(<BatchExportButton selectedApplicants={[ANNA, BERND]} />);
    await user.click(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 von 2 Bewerbern erfolgreich an zvoove übertragen."));
    expect(exportApplicantsToZvooveActionMock).toHaveBeenCalledTimes(1);
    expect(exportApplicantsToZvooveActionMock).toHaveBeenCalledWith([ANNA.applicantId, BERND.applicantId]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("partial failure is never shown as a full success, and each applicant gets its own result", async () => {
    const user = userEvent.setup();
    exportApplicantsToZvooveActionMock.mockResolvedValue({
      status: "completed",
      items: [
        { applicantId: ANNA.applicantId, result: EXPORTED },
        { applicantId: BERND.applicantId, result: { success: false, code: "data_invalid", nextAction: "correct_data" } },
        { applicantId: CLARA.applicantId, result: EXPORTED },
      ],
    });

    render(<BatchExportButton selectedApplicants={[ANNA, BERND, CLARA]} />);
    await user.click(screen.getByRole("button", { name: "3 Bewerber an zvoove übertragen" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "2 von 3 Bewerbern erfolgreich an zvoove übertragen. 1 Übertragung fehlgeschlagen.",
      ),
    );
    const items = resultList().querySelectorAll("li");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Anna Muster: Der Bewerber wurde erfolgreich an Zvoove übertragen.");
    expect(items[1]).toHaveTextContent("Bernd Zwei: Die Bewerberdaten konnten nicht übertragen werden.");
    expect(items[2]).toHaveTextContent("Clara Drei: Der Bewerber wurde erfolgreich an Zvoove übertragen.");
    // Successful exports still refresh so the list reflects their new state.
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("an all-failed batch does not refresh when no result calls for it", async () => {
    const user = userEvent.setup();
    exportApplicantsToZvooveActionMock.mockResolvedValue({
      status: "completed",
      items: [{ applicantId: ANNA.applicantId, result: { success: false, code: "export_unavailable", nextAction: "manual_review" } }],
    });

    render(<BatchExportButton selectedApplicants={[ANNA]} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("0 von 1 Bewerber erfolgreich an zvoove übertragen. 1 Übertragung fehlgeschlagen."),
    );
    expect(resultList()).toHaveTextContent("Anna Muster: Die Übertragung ist derzeit nicht möglich.");
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("a rejected (not authorized) request shows the session message", async () => {
    const user = userEvent.setup();
    exportApplicantsToZvooveActionMock.mockResolvedValue({ status: "rejected", code: "not_authorized" });

    render(<BatchExportButton selectedApplicants={[ANNA]} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.",
    );
  });

  test("a failed call claims no outcome and reloads the authoritative state", async () => {
    const user = userEvent.setup();
    exportApplicantsToZvooveActionMock.mockRejectedValue(new Error("network"));

    render(<BatchExportButton selectedApplicants={[ANNA]} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Die Übertragung konnte nicht vollständig bestätigt werden.");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" })).toBeEnabled();
  });

  test("the button is disabled while the transfer is in flight", async () => {
    const user = userEvent.setup();
    let resolve!: (value: unknown) => void;
    exportApplicantsToZvooveActionMock.mockReturnValue(new Promise((r) => (resolve = r)));

    render(<BatchExportButton selectedApplicants={[ANNA]} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    expect(screen.getByRole("button", { name: "Wird an Zvoove übertragen…" })).toBeDisabled();
    resolve({ status: "completed", items: [{ applicantId: ANNA.applicantId, result: EXPORTED }] });
    await waitFor(() => expect(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" })).toBeEnabled());
    expect(exportApplicantsToZvooveActionMock).toHaveBeenCalledTimes(1);
  });
});
