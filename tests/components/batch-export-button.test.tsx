// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BatchExportButton, type BatchExportSelection } from "@/components/office/batch-export-button";
import type { OfficeZvooveExportResult } from "@/lib/office/zvoove-export-service";

const ANNA: BatchExportSelection = { applicantId: "11111111-1111-1111-1111-111111111111", displayName: "Anna Muster" };
const BERND: BatchExportSelection = { applicantId: "22222222-2222-2222-2222-222222222222", displayName: "Bernd Zwei" };
const CLARA: BatchExportSelection = { applicantId: "33333333-3333-3333-3333-333333333333", displayName: "Clara Drei" };

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));

// The bulk button reuses the detail page's single-applicant Server
// Action — this mock is the whole outbound boundary for these tests.
const { exportApplicantToZvooveActionMock } = vi.hoisted(() => ({
  exportApplicantToZvooveActionMock: vi.fn(),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  exportApplicantToZvooveAction: exportApplicantToZvooveActionMock,
}));

const fetchMock = vi.fn();
const createObjectUrlMock = vi.fn(() => "blob:mock-url");

const EXPORTED: OfficeZvooveExportResult = { success: true, code: "exported", nextAction: "none" };
const EXPORTED_DOCUMENTS_NEED_ATTENTION: OfficeZvooveExportResult = {
  success: true,
  code: "exported_documents_need_attention",
  nextAction: "manual_review",
  documentStates: [{ documentId: "doc-1", state: "reconciliation_required" }],
};
const DATA_INVALID: OfficeZvooveExportResult = { success: false, code: "data_invalid", nextAction: "correct_data" };
const EXPORT_UNAVAILABLE: OfficeZvooveExportResult = { success: false, code: "export_unavailable", nextAction: "manual_review" };

function resultsByApplicant(results: Record<string, OfficeZvooveExportResult>) {
  exportApplicantToZvooveActionMock.mockImplementation(async (applicantId: string) => results[applicantId]);
}

function resultItems() {
  return screen.getByRole("list", { name: "Ergebnis der zvoove-Übertragung" }).querySelectorAll("li");
}

describe("BatchExportButton — zvoove bulk transfer", () => {
  beforeEach(() => {
    refreshMock.mockReset();
    exportApplicantToZvooveActionMock.mockReset();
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

  test("one selected applicant goes through the single-applicant export action and is reported exported", async () => {
    const user = userEvent.setup();
    const onTransferred = vi.fn();
    resultsByApplicant({ [ANNA.applicantId]: EXPORTED });

    render(<BatchExportButton selectedApplicants={[ANNA]} onTransferred={onTransferred} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 von 1 Bewerber erfolgreich an zvoove übertragen."));
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledTimes(1);
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledWith(ANNA.applicantId);
    expect(resultItems()[0]).toHaveTextContent("Anna Muster: Der Bewerber wurde erfolgreich an Zvoove übertragen.");
    expect(onTransferred).toHaveBeenCalledWith([ANNA.applicantId]);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("multiple applicants are processed one call each, strictly one after another, in selection order", async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    let inFlight = 0;
    exportApplicantToZvooveActionMock.mockImplementation(async (applicantId: string) => {
      inFlight += 1;
      expect(inFlight).toBe(1);
      order.push(applicantId);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return EXPORTED;
    });

    render(<BatchExportButton selectedApplicants={[ANNA, BERND, CLARA]} />);
    await user.click(screen.getByRole("button", { name: "3 Bewerber an zvoove übertragen" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("3 von 3 Bewerbern erfolgreich an zvoove übertragen."));
    expect(order).toEqual([ANNA.applicantId, BERND.applicantId, CLARA.applicantId]);
  });

  test("no browser download of any kind happens", async () => {
    const user = userEvent.setup();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click");
    resultsByApplicant({ [ANNA.applicantId]: EXPORTED, [BERND.applicantId]: EXPORTED });

    render(<BatchExportButton selectedApplicants={[ANNA, BERND]} />);
    await user.click(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" }));

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    clickSpy.mockRestore();
  });

  test("exported with documents needing attention is a transfer with a document warning — never a failure", async () => {
    const user = userEvent.setup();
    const onTransferred = vi.fn();
    resultsByApplicant({ [ANNA.applicantId]: EXPORTED_DOCUMENTS_NEED_ATTENTION, [BERND.applicantId]: EXPORTED });

    render(<BatchExportButton selectedApplicants={[ANNA, BERND]} onTransferred={onTransferred} />);
    await user.click(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "2 von 2 Bewerbern erfolgreich an zvoove übertragen. Bei 1 davon müssen Dokumente geprüft werden.",
      ),
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("fehlgeschlagen");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const [anna] = resultItems();
    expect(anna).toHaveAttribute("data-outcome", "documents_need_attention");
    expect(anna).toHaveTextContent("Anna Muster: Der Bewerber wurde erfolgreich an Zvoove übertragen.");
    expect(anna).toHaveTextContent("Mindestens ein Dokument konnte nicht übertragen werden.");
    expect(onTransferred).toHaveBeenCalledWith([ANNA.applicantId, BERND.applicantId]);
  });

  test("partial failure: A succeeds, B fails, C still runs and succeeds — only A and C leave the selection", async () => {
    const user = userEvent.setup();
    const onTransferred = vi.fn();
    resultsByApplicant({ [ANNA.applicantId]: EXPORTED, [BERND.applicantId]: DATA_INVALID, [CLARA.applicantId]: EXPORTED });

    render(<BatchExportButton selectedApplicants={[ANNA, BERND, CLARA]} onTransferred={onTransferred} />);
    await user.click(screen.getByRole("button", { name: "3 Bewerber an zvoove übertragen" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "2 von 3 Bewerbern erfolgreich an zvoove übertragen. 1 Übertragung fehlgeschlagen.",
      ),
    );
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledTimes(3);
    const items = resultItems();
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveAttribute("data-outcome", "exported");
    expect(items[1]).toHaveAttribute("data-outcome", "failed");
    expect(items[1]).toHaveTextContent("Bernd Zwei: Die Bewerberdaten konnten nicht übertragen werden.");
    expect(items[2]).toHaveAttribute("data-outcome", "exported");
    expect(onTransferred).toHaveBeenCalledWith([ANNA.applicantId, CLARA.applicantId]);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("an applicant refused by the claim (e.g. another branch's manipulated id) fails safely and alone", async () => {
    const user = userEvent.setup();
    const onTransferred = vi.fn();
    resultsByApplicant({ [ANNA.applicantId]: EXPORT_UNAVAILABLE });

    render(<BatchExportButton selectedApplicants={[ANNA]} onTransferred={onTransferred} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("0 von 1 Bewerber erfolgreich an zvoove übertragen. 1 Übertragung fehlgeschlagen."),
    );
    expect(resultItems()[0]).toHaveTextContent("Anna Muster: Die Übertragung ist derzeit nicht möglich.");
    expect(onTransferred).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("an already-exported applicant on retry is refused by the claim, not exported twice", async () => {
    const user = userEvent.setup();
    resultsByApplicant({ [ANNA.applicantId]: { success: false, code: "not_export_ready", nextAction: "correct_data" } });

    render(<BatchExportButton selectedApplicants={[ANNA]} />);
    await user.click(screen.getByRole("button", { name: "1 Bewerber an zvoove übertragen" }));

    await waitFor(() => expect(resultItems()[0]).toHaveTextContent("Dieser Bewerber ist nicht mehr exportbereit."));
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledTimes(1);
    // Refresh so the stale export_ready row disappears from the list.
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("duplicate ids in the selection start only one export per applicant", async () => {
    const user = userEvent.setup();
    resultsByApplicant({ [ANNA.applicantId]: EXPORTED, [BERND.applicantId]: EXPORTED });

    render(<BatchExportButton selectedApplicants={[ANNA, ANNA, BERND]} />);
    await user.click(screen.getByRole("button", { name: "3 Bewerber an zvoove übertragen" }));

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(exportApplicantToZvooveActionMock.mock.calls.map(([id]) => id)).toEqual([ANNA.applicantId, BERND.applicantId]);
  });

  test("a thrown call claims no outcome for that applicant, the rest still run, and the page refreshes", async () => {
    const user = userEvent.setup();
    const onTransferred = vi.fn();
    exportApplicantToZvooveActionMock.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(EXPORTED);

    render(<BatchExportButton selectedApplicants={[ANNA, BERND]} onTransferred={onTransferred} />);
    await user.click(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("1 von 2 Bewerbern erfolgreich an zvoove übertragen. 1 Übertragung fehlgeschlagen."),
    );
    expect(resultItems()[0]).toHaveTextContent("Anna Muster: Die Übertragung konnte nicht bestätigt werden.");
    expect(onTransferred).toHaveBeenCalledWith([BERND.applicantId]);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("the button is disabled and shows progress while transfers are running", async () => {
    const user = userEvent.setup();
    let resolveFirst!: (value: OfficeZvooveExportResult) => void;
    exportApplicantToZvooveActionMock
      .mockReturnValueOnce(new Promise<OfficeZvooveExportResult>((r) => (resolveFirst = r)))
      .mockResolvedValueOnce(EXPORTED);

    render(<BatchExportButton selectedApplicants={[ANNA, BERND]} />);
    await user.click(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" }));

    expect(screen.getByRole("button", { name: "Wird an Zvoove übertragen… (0 von 2)" })).toBeDisabled();
    resolveFirst(EXPORTED);
    await waitFor(() => expect(screen.getByRole("button", { name: "2 Bewerber an zvoove übertragen" })).toBeEnabled());
    expect(exportApplicantToZvooveActionMock).toHaveBeenCalledTimes(2);
  });
});
