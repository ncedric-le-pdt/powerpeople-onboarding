// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantWorkflowSection } from "@/components/office/applicant-workflow-section";
import type { OfficeApplicantWorkflow, OfficeWorkflowEvent } from "@/lib/office/applicant-workflow-service";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/office/(dashboard)/applicants/[applicantId]/actions", () => ({
  transitionWorkflowAction: vi.fn(),
  getExportHistoryAction: vi.fn(),
  exportApplicantToZvooveAction: vi.fn(),
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const MISSING_INFO_WORKFLOW: OfficeApplicantWorkflow = {
  status: "missing_info_requested",
  clarificationReason: null,
  lastChangedBy: "88888888-8888-8888-8888-888888888888",
  createdAt: "2026-08-01T10:00:00Z",
  updatedAt: "2026-08-02T12:00:00Z",
};

describe("ApplicantWorkflowSection", () => {
  test("shows an explicit not-submitted message and no actions when workflow is null", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={null} history={[]} />);

    expect(screen.getByText("Die Bewerbung wurde noch nicht eingereicht.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  test("shows the current status badge and last-changed timestamp", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={[]} />);

    expect(screen.getByText("In Nachreichung")).toBeInTheDocument();
    expect(screen.getByText(/Letzte Änderung:/)).toBeInTheDocument();
  });

  test("shows the clarification reason when present", () => {
    const workflow: OfficeApplicantWorkflow = { ...MISSING_INFO_WORKFLOW, clarificationReason: "Bitte Steuer-ID nachreichen" };
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={workflow} history={[]} />);

    expect(screen.getByText("Rückfragegrund:")).toBeInTheDocument();
    expect(screen.getByText("Bitte Steuer-ID nachreichen")).toBeInTheDocument();
  });

  test("does not show a clarification reason block when there is none", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={[]} />);

    expect(screen.queryByText("Rückfragegrund:")).not.toBeInTheDocument();
  });

  test("renders the action valid for the current state", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={[]} />);

    expect(screen.getByRole("button", { name: "Nachreichung erhalten bestätigen" })).toBeInTheDocument();
  });

  test("no Verlauf block when history is empty", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={[]} />);

    expect(screen.queryByText("Verlauf")).not.toBeInTheDocument();
  });

  test("renders every history event, oldest first, with reasons where present", () => {
    const history: OfficeWorkflowEvent[] = [
      {
        eventId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        fromStatus: null,
        toStatus: "new",
        changedBy: null,
        reason: null,
        createdAt: "2026-08-01T10:00:00Z",
      },
      {
        eventId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        fromStatus: "new",
        toStatus: "missing_info_requested",
        changedBy: "88888888-8888-8888-8888-888888888888",
        reason: "Bitte Steuer-ID nachreichen",
        createdAt: "2026-08-02T12:00:00Z",
      },
      {
        eventId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        fromStatus: "missing_info_requested",
        toStatus: "supplied",
        changedBy: "88888888-8888-8888-8888-888888888888",
        reason: null,
        createdAt: "2026-08-03T09:00:00Z",
      },
    ];
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={history} />);

    expect(screen.getByText("Verlauf")).toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Neu");
    expect(items[1]).toHaveTextContent("Neu → In Nachreichung");
    expect(items[1]).toHaveTextContent("Bitte Steuer-ID nachreichen");
    expect(items[2]).toHaveTextContent("In Nachreichung → Nachgereicht");
  });

  // Launch-critical Office UI ticket: office_transition_applicant_workflow
  // (the only product path that ever writes applicant_workflow_events)
  // sets a non-null reason exclusively for the missing_info_requested
  // transition — any other transition carrying one can only be an
  // out-of-band administrative write (e.g. a one-time controlled-test
  // reset), never normal Office usage. The transition itself must still
  // be visible; only the free-text reason is withheld, and only for
  // transitions other than missing_info_requested — no applicant id or
  // note text is ever matched.
  test("a non-null reason on a transition other than missing_info_requested is never shown, but the transition itself still is", () => {
    const history: OfficeWorkflowEvent[] = [
      {
        eventId: "dddddddd-dddd-dddd-dddd-dddddddddddd",
        fromStatus: "exported",
        toStatus: "export_ready",
        changedBy: null,
        reason: "Controlled T11 unified Zvoove export validation reset — administrative, one-time, this applicant only.",
        createdAt: "2026-09-22T09:17:00Z",
      },
    ];
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={history} />);

    const item = screen.getByRole("listitem");
    expect(item).toHaveTextContent("Exportiert → Exportbereit");
    expect(item).not.toHaveTextContent("Controlled T11");
    expect(item).not.toHaveTextContent("administrative");
    expect(screen.queryByText(/Controlled T11/)).not.toBeInTheDocument();
  });

  test("the terminal export_ready state renders no workflow-transition buttons, only An zvoove übertragen, Dokumente herunterladen, and Exportverlauf", () => {
    const workflow: OfficeApplicantWorkflow = { ...MISSING_INFO_WORKFLOW, status: "export_ready" };
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={workflow} history={[]} />);

    expect(screen.getByText("Exportbereit")).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "An zvoove übertragen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dokumente herunterladen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exportverlauf" })).toBeInTheDocument();
  });

  test("Exportverlauf is not shown before export_ready (no export is possible yet)", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={MISSING_INFO_WORKFLOW} history={[]} />);

    expect(screen.queryByRole("button", { name: "Exportverlauf" })).not.toBeInTheDocument();
  });

  // Ticket T9.4: once exported, "An zvoove übertragen" disappears (no
  // re-export path exists), but "Dokumente herunterladen" and
  // Exportverlauf remain available — the ZIP/document bundle no longer
  // has any bearing on workflow status.
  test("the exported state renders only Dokumente herunterladen and Exportverlauf — no An zvoove übertragen, no workflow-transition buttons", () => {
    const workflow: OfficeApplicantWorkflow = { ...MISSING_INFO_WORKFLOW, status: "exported" };
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={workflow} history={[]} />);

    expect(screen.getByText("Exportiert")).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "An zvoove übertragen" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dokumente herunterladen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exportverlauf" })).toBeInTheDocument();
  });
});
