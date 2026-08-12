// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkflowActions } from "@/components/office/workflow-actions";
import { transitionWorkflowAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  transitionWorkflowAction: vi.fn(),
}));

const mockedTransition = vi.mocked(transitionWorkflowAction);

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

describe("WorkflowActions", () => {
  beforeEach(() => {
    refreshMock.mockReset();
    mockedTransition.mockReset();
  });

  test("renders nothing when there is no workflow yet (status null)", () => {
    const { container } = render(<WorkflowActions applicantId={APPLICANT_ID} status={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders nothing for the terminal export_ready state", () => {
    const { container } = render(<WorkflowActions applicantId={APPLICANT_ID} status="export_ready" />);
    expect(container).toBeEmptyDOMElement();
  });

  test("submitted offers only Prüfung starten", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="submitted" />);
    expect(screen.getByRole("button", { name: "Prüfung starten" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rückfrage erforderlich" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Freigeben" })).not.toBeInTheDocument();
  });

  test("in_review offers Rückfrage erforderlich and Freigeben", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="in_review" />);
    expect(screen.getByRole("button", { name: "Rückfrage erforderlich" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Freigeben" })).toBeInTheDocument();
  });

  test("clarification_required offers only Korrektur erhalten bestätigen", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="clarification_required" />);
    expect(screen.getByRole("button", { name: "Korrektur erhalten bestätigen" })).toBeInTheDocument();
  });

  test("applicant_corrected offers only Erneut prüfen", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="applicant_corrected" />);
    expect(screen.getByRole("button", { name: "Erneut prüfen" })).toBeInTheDocument();
  });

  test("approved offers only Exportbereit markieren", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="approved" />);
    expect(screen.getByRole("button", { name: "Exportbereit markieren" })).toBeInTheDocument();
  });

  test("clicking a simple-transition button opens a confirmation dialog before calling the action", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="submitted" />);

    await user.click(screen.getByRole("button", { name: "Prüfung starten" }));

    expect(screen.getByRole("heading", { name: "Prüfung starten" })).toBeInTheDocument();
    expect(mockedTransition).not.toHaveBeenCalled();
  });

  test("confirming the dialog calls the action with the target status and refreshes on success", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: true });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="submitted" />);

    await user.click(screen.getByRole("button", { name: "Prüfung starten" }));
    // Two "Prüfung starten" now exist: the trigger button and the dialog's confirm button.
    const dialogConfirm = screen.getAllByRole("button", { name: "Prüfung starten" })[1];
    await user.click(dialogConfirm);

    expect(mockedTransition).toHaveBeenCalledWith(APPLICANT_ID, "in_review");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Prüfung starten" })).not.toBeInTheDocument();
  });

  test("cancelling the confirmation dialog calls no action", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="approved" />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(screen.queryByRole("heading", { name: "Als exportbereit markieren" })).not.toBeInTheDocument();
    expect(mockedTransition).not.toHaveBeenCalled();
  });

  test("a failed confirmation shows an error inside the dialog and does not refresh", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: false, error: "Fehler." });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="approved" />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));
    const dialogConfirm = screen.getAllByRole("button", { name: "Exportbereit markieren" })[1];
    await user.click(dialogConfirm);

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Als exportbereit markieren" })).toBeInTheDocument();
  });

  test("Rückfrage erforderlich opens the clarification dialog, not the generic confirm dialog", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="in_review" />);

    await user.click(screen.getByRole("button", { name: "Rückfrage erforderlich" }));

    expect(screen.getByRole("heading", { name: "Rückfrage stellen" })).toBeInTheDocument();
    expect(screen.getByLabelText(/Rückfragegrund/)).toBeInTheDocument();
  });

  test("submitting the clarification dialog with a reason transitions to clarification_required and refreshes", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: true });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="in_review" />);

    await user.click(screen.getByRole("button", { name: "Rückfrage erforderlich" }));
    await user.type(screen.getByLabelText(/Rückfragegrund/), "Bitte Ausweis nachreichen");
    await user.click(screen.getByRole("button", { name: "Rückfrage senden" }));

    expect(mockedTransition).toHaveBeenCalledWith(APPLICANT_ID, "clarification_required", "Bitte Ausweis nachreichen");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Rückfrage stellen" })).not.toBeInTheDocument();
  });

  test("the clarification submit button is disabled until a reason is entered", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="in_review" />);

    await user.click(screen.getByRole("button", { name: "Rückfrage erforderlich" }));
    expect(screen.getByRole("button", { name: "Rückfrage senden" })).toBeDisabled();

    await user.type(screen.getByLabelText(/Rückfragegrund/), "x");
    expect(screen.getByRole("button", { name: "Rückfrage senden" })).toBeEnabled();
  });

  test("a failed clarification submission keeps the dialog open and shows the error inside it", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: false, error: "Fehler." });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="in_review" />);

    await user.click(screen.getByRole("button", { name: "Rückfrage erforderlich" }));
    await user.type(screen.getByLabelText(/Rückfragegrund/), "x");
    await user.click(screen.getByRole("button", { name: "Rückfrage senden" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(screen.getByRole("heading", { name: "Rückfrage stellen" })).toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
