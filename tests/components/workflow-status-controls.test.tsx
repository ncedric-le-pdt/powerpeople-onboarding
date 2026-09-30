// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkflowStatusControls } from "@/components/office/workflow-status-controls";
import { transitionWorkflowAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeApplicantWorkflow } from "@/lib/office/applicant-workflow-service";

// router.refresh() is a no-op here on purpose: the card must become
// correct from the action result alone, never from a refresh.
const refreshMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  transitionWorkflowAction: vi.fn(),
  exportApplicantToZvooveAction: vi.fn(),
  getExportHistoryAction: vi.fn(),
  getZvooveExportHistoryAction: vi.fn(),
}));

const mockedTransition = vi.mocked(transitionWorkflowAction);
const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

function workflow(overrides: Partial<OfficeApplicantWorkflow> = {}): OfficeApplicantWorkflow {
  return {
    status: "new",
    clarificationReason: null,
    lastChangedBy: null,
    createdAt: "2026-09-30T10:00:00Z",
    updatedAt: "2026-09-30T10:00:00Z",
    ...overrides,
  };
}

async function confirm(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("button", { name: label }));
  await user.click(screen.getAllByRole("button", { name: label })[1]);
}

beforeEach(() => {
  refreshMock.mockReset();
  mockedTransition.mockReset();
});

describe("WorkflowStatusControls", () => {
  test("Exportbereit markieren: badge and export-dependent controls update immediately from the returned state", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: true, workflow: { status: "export_ready", newClarificationReason: null } });
    render(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={workflow({ status: "supplied" })} serverEventCount={1} />);
    expect(screen.getByText("Nachgereicht", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dokumente herunterladen" })).not.toBeInTheDocument();

    await confirm(user, "Exportbereit markieren");

    expect(await screen.findByText("Exportbereit", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Exportbereit markieren" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "An zvoove übertragen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dokumente herunterladen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exportverlauf" })).toBeInTheDocument();
    expect(mockedTransition).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  test("a failed transition keeps the previous status and controls and shows the existing error", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: false, error: "Fehler." });
    render(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={workflow({ status: "supplied" })} serverEventCount={1} />);

    await confirm(user, "Exportbereit markieren");

    expect(await screen.findByRole("alert")).toHaveTextContent("Fehler.");
    expect(screen.getByText("Nachgereicht", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dokumente herunterladen" })).not.toBeInTheDocument();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  test("requesting information shows the returned status and Rückfragegrund immediately", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({
      success: true,
      workflow: { status: "missing_info_requested", newClarificationReason: "Bitte Steuer-ID nachreichen" },
    });
    render(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={workflow()} serverEventCount={1} />);

    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Rückfragegrund/), "Bitte Steuer-ID nachreichen");
    await user.click(screen.getByRole("button", { name: "Rückfrage senden" }));

    expect(await screen.findByText("In Nachreichung", { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/Rückfragegrund:/).parentElement).toHaveTextContent("Bitte Steuer-ID nachreichen");
    expect(screen.getByRole("button", { name: "Nachreichung erhalten bestätigen" })).toBeInTheDocument();
  });

  test("a transition that does not write a reason keeps the existing Rückfragegrund", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: true, workflow: { status: "supplied", newClarificationReason: null } });
    render(
      <WorkflowStatusControls
        applicantId={APPLICANT_ID}
        workflow={workflow({ status: "missing_info_requested", clarificationReason: "Alter Grund" })}
        serverEventCount={2}
      />,
    );

    await confirm(user, "Nachreichung erhalten bestätigen");

    expect(await screen.findByText("Nachgereicht", { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/Rückfragegrund:/).parentElement).toHaveTextContent("Alter Grund");
  });

  test("newer server data wins over the returned state once it arrives", async () => {
    const user = userEvent.setup();
    mockedTransition.mockResolvedValue({ success: true, workflow: { status: "export_ready", newClarificationReason: null } });
    const { rerender } = render(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={workflow({ status: "supplied" })} serverEventCount={1} />);
    await confirm(user, "Exportbereit markieren");
    expect(await screen.findByText("Exportbereit", { exact: true })).toBeInTheDocument();

    // Server data that includes this transition (and a later one) arrives.
    rerender(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={workflow({ status: "exported" })} serverEventCount={3} />);
    expect(screen.getByText("Exportiert", { exact: true })).toBeInTheDocument();
  });

  test("chained transitions: a late refresh with OLDER server data never moves the card backwards, and the Rückfragegrund carries over", async () => {
    const user = userEvent.setup();
    mockedTransition.mockImplementation(async (_id, target, reason) => ({
      success: true,
      workflow: { status: target, newClarificationReason: target === "missing_info_requested" ? (reason ?? "").trim() : null },
    }));
    const { rerender } = render(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={workflow()} serverEventCount={1} />);

    // new -> missing_info_requested
    await user.click(screen.getByRole("button", { name: "Informationen anfordern" }));
    await user.type(screen.getByLabelText(/Rückfragegrund/), "Bitte Steuer-ID nachreichen");
    await user.click(screen.getByRole("button", { name: "Rückfrage senden" }));
    expect(await screen.findByText("In Nachreichung", { exact: true })).toBeInTheDocument();

    // missing_info_requested -> supplied, before the first refresh applied
    await confirm(user, "Nachreichung erhalten bestätigen");
    expect(await screen.findByText("Nachgereicht", { exact: true })).toBeInTheDocument();
    expect(screen.getByText(/Rückfragegrund:/).parentElement).toHaveTextContent("Bitte Steuer-ID nachreichen");

    // The refresh from the first transition now arrives late with older data.
    rerender(
      <WorkflowStatusControls
        applicantId={APPLICANT_ID}
        workflow={workflow({ status: "missing_info_requested", clarificationReason: "Bitte Steuer-ID nachreichen" })}
        serverEventCount={2}
      />,
    );
    expect(screen.getByText("Nachgereicht", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("In Nachreichung", { exact: true })).not.toBeInTheDocument();

    // supplied -> export_ready still works from the displayed state.
    await confirm(user, "Exportbereit markieren");
    expect(await screen.findByText("Exportbereit", { exact: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dokumente herunterladen" })).toBeInTheDocument();

    // Server data that has caught up (3 transitions => 4 events) takes over.
    rerender(
      <WorkflowStatusControls
        applicantId={APPLICANT_ID}
        workflow={workflow({ status: "export_ready", clarificationReason: "Bitte Steuer-ID nachreichen" })}
        serverEventCount={4}
      />,
    );
    expect(screen.getByText("Exportbereit", { exact: true })).toBeInTheDocument();
    expect(mockedTransition).toHaveBeenCalledTimes(3);
  });

  test("no workflow yet: explicit message and no controls", () => {
    render(<WorkflowStatusControls applicantId={APPLICANT_ID} workflow={null} serverEventCount={0} />);
    expect(screen.getByText("Die Bewerbung wurde noch nicht eingereicht.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
