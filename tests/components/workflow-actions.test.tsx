// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkflowActions } from "@/components/office/workflow-actions";
import {
  createInformationRequestAction,
  transitionWorkflowAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  transitionWorkflowAction: vi.fn(),
  createInformationRequestAction: vi.fn(),
}));

const mockedTransition = vi.mocked(transitionWorkflowAction);
const mockedCreateRequest = vi.mocked(createInformationRequestAction);

const REQUEST_ID = "88888888-8888-8888-8888-888888888888";

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

describe("WorkflowActions", () => {
  beforeEach(() => {
    refreshMock.mockReset();
    mockedTransition.mockReset();
    mockedCreateRequest.mockReset();
  });

  test("renders nothing when there is no workflow yet (status null)", () => {
    const { container } = render(<WorkflowActions applicantId={APPLICANT_ID} status={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders nothing for the terminal export_ready state", () => {
    const { container } = render(<WorkflowActions applicantId={APPLICANT_ID} status="export_ready" />);
    expect(container).toBeEmptyDOMElement();
  });

  test("renders nothing for the terminal exported state", () => {
    const { container } = render(<WorkflowActions applicantId={APPLICANT_ID} status="exported" />);
    expect(container).toBeEmptyDOMElement();
  });

  test("new offers Informationen anfordern and Exportbereit markieren", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" />);
    expect(screen.getByRole("button", { name: "Informationen anfordern" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exportbereit markieren" })).toBeInTheDocument();
  });

  test("missing_info_requested offers only Nachreichung erhalten bestätigen", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="missing_info_requested" />);
    expect(screen.getByRole("button", { name: "Nachreichung erhalten bestätigen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Informationen anfordern" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Exportbereit markieren" })).not.toBeInTheDocument();
  });

  test("supplied offers Erneut Informationen anfordern and Exportbereit markieren", () => {
    render(<WorkflowActions applicantId={APPLICANT_ID} status="supplied" />);
    expect(screen.getByRole("button", { name: "Erneut Informationen anfordern" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exportbereit markieren" })).toBeInTheDocument();
  });

  test("clicking a simple-transition button opens a confirmation dialog before calling the action", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));

    expect(screen.getByRole("heading", { name: "Als exportbereit markieren" })).toBeInTheDocument();
    expect(mockedTransition).not.toHaveBeenCalled();
  });

  test("confirming the dialog calls the action with the target status and refreshes on success", async () => {
    const user = userEvent.setup();
    mockedTransition.mockImplementation(async (_applicantId, target, reason) => ({
      success: true,
      workflow: { status: target, newClarificationReason: target === "missing_info_requested" ? (reason ?? "").trim() : null },
    }));
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));
    // Two "Exportbereit markieren" now exist: the trigger button and the dialog's confirm button.
    const dialogConfirm = screen.getAllByRole("button", { name: "Exportbereit markieren" })[1];
    await user.click(dialogConfirm);

    expect(mockedTransition).toHaveBeenCalledWith(APPLICANT_ID, "export_ready");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Als exportbereit markieren" })).not.toBeInTheDocument();
  });

  test("cancelling the confirmation dialog calls no action", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="supplied" />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(screen.queryByRole("heading", { name: "Als exportbereit markieren" })).not.toBeInTheDocument();
    expect(mockedTransition).not.toHaveBeenCalled();
  });

  test("a failed confirmation shows an error inside the dialog and does not refresh", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: false, error: "Fehler." });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="supplied" />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));
    const dialogConfirm = screen.getAllByRole("button", { name: "Exportbereit markieren" })[1];
    await user.click(dialogConfirm);

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Als exportbereit markieren" })).toBeInTheDocument();
  });

  test("Informationen anfordern opens the information request dialog, not the generic confirm dialog", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));

    expect(screen.getByRole("heading", { name: "Informationen anfordern" })).toBeInTheDocument();
    expect(screen.getByLabelText(/Nachricht an die Bewerber:in/)).toBeInTheDocument();
  });

  test("submitting the dialog creates the request (not a bare transition), reports the transition and refreshes", async () => {
    const user = userEvent.setup();
    const onTransitioned = vi.fn();
    mockedCreateRequest.mockResolvedValue({
      success: true,
      requestId: REQUEST_ID,
      snapshot: null,
      delivery: "sent",
      workflow: { status: "missing_info_requested", newClarificationReason: "Bitte Steuer-ID nachreichen" },
    });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" onTransitioned={onTransitioned} />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Bitte Steuer-ID nachreichen");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(mockedCreateRequest).toHaveBeenCalledWith(APPLICANT_ID, "Bitte Steuer-ID nachreichen", expect.any(String));
    expect(mockedTransition).not.toHaveBeenCalled();
    expect(onTransitioned).toHaveBeenCalledWith({ status: "missing_info_requested", newClarificationReason: "Bitte Steuer-ID nachreichen" });
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status")).toHaveTextContent("per E-Mail versendet");
    expect(screen.queryByRole("heading", { name: "Informationen anfordern" })).not.toBeInTheDocument();
  });

  test("supplied's Erneut Informationen anfordern opens the same dialog", async () => {
    const user = userEvent.setup();
    mockedCreateRequest.mockResolvedValue({
      success: true,
      requestId: REQUEST_ID,
      snapshot: null,
      delivery: "sent",
      workflow: { status: "missing_info_requested", newClarificationReason: "Es fehlt noch etwas" },
    });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="supplied" />);

    await user.click(screen.getByRole("button", { name: "Erneut Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Es fehlt noch etwas");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(mockedCreateRequest).toHaveBeenCalledWith(APPLICANT_ID, "Es fehlt noch etwas", expect.any(String));
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("the submit button is disabled until a message is entered", async () => {
    const user = userEvent.setup();
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    expect(screen.getByRole("button", { name: "Anfrage senden" })).toBeDisabled();

    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "x");
    expect(screen.getByRole("button", { name: "Anfrage senden" })).toBeEnabled();
  });

  test("a failed request keeps the dialog open, keeps the message and shows the error inside it", async () => {
    const user = userEvent.setup();
    const onTransitioned = vi.fn();
    mockedCreateRequest.mockResolvedValue({ success: false, error: "Fehler." });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" onTransitioned={onTransitioned} />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Meine Frage");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(screen.getByRole("heading", { name: "Informationen anfordern" })).toBeInTheDocument();
    expect(screen.getByLabelText(/Nachricht an die Bewerber:in/)).toHaveValue("Meine Frage");
    expect(onTransitioned).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("a retry after a failure reuses the same request key, so it can never create a second request", async () => {
    const user = userEvent.setup();
    mockedCreateRequest.mockResolvedValueOnce({ success: false, error: "Fehler." });
    mockedCreateRequest.mockResolvedValueOnce({ success: true, requestId: REQUEST_ID,
      snapshot: null, delivery: null, workflow: null });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Frage");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(mockedCreateRequest).toHaveBeenCalledTimes(2);
    expect(mockedCreateRequest.mock.calls[0][2]).toBe(mockedCreateRequest.mock.calls[1][2]);
  });

  test("a request whose email failed is stored, tells Office so, and still reports the transition", async () => {
    const user = userEvent.setup();
    const onTransitioned = vi.fn();
    mockedCreateRequest.mockResolvedValue({
      success: true,
      requestId: REQUEST_ID,
      snapshot: null,
      delivery: "failed",
      workflow: { status: "missing_info_requested", newClarificationReason: "Frage" },
    });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="new" onTransitioned={onTransitioned} />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Nachricht an die Bewerber:in/), "Frage");
    await user.click(screen.getByRole("button", { name: "Anfrage senden" }));

    expect(await screen.findByRole("status")).toHaveTextContent("E-Mail konnte aber nicht versendet werden");
    expect(onTransitioned).toHaveBeenCalledTimes(1);
  });

  test("missing_info_requested's confirm transitions to supplied", async () => {
    const user = userEvent.setup();
    mockedTransition.mockImplementation(async (_applicantId, target, reason) => ({
      success: true,
      workflow: { status: target, newClarificationReason: target === "missing_info_requested" ? (reason ?? "").trim() : null },
    }));
    render(<WorkflowActions applicantId={APPLICANT_ID} status="missing_info_requested" />);

    await user.click(screen.getByRole("button", { name: "Nachreichung erhalten bestätigen" }));
    const dialogConfirm = screen.getAllByRole("button", { name: "Nachreichung erhalten bestätigen" })[1];
    await user.click(dialogConfirm);

    expect(mockedTransition).toHaveBeenCalledWith(APPLICANT_ID, "supplied");
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });
  test("a successful transition hands the returned state to onTransitioned; a failed one does not", async () => {
    const user = userEvent.setup();
    const onTransitioned = vi.fn();
    mockedTransition.mockResolvedValueOnce({ success: false, error: "Fehler." });
    mockedTransition.mockResolvedValueOnce({ success: true, workflow: { status: "export_ready", newClarificationReason: null } });
    render(<WorkflowActions applicantId={APPLICANT_ID} status="supplied" onTransitioned={onTransitioned} />);

    await user.click(screen.getByRole("button", { name: "Exportbereit markieren" }));
    await user.click(screen.getAllByRole("button", { name: "Exportbereit markieren" })[1]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(onTransitioned).not.toHaveBeenCalled();

    await user.click(screen.getAllByRole("button", { name: "Exportbereit markieren" })[1]);
    expect(onTransitioned).toHaveBeenCalledTimes(1);
    expect(onTransitioned).toHaveBeenCalledWith({ status: "export_ready", newClarificationReason: null });
  });
});
