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
}));

const APPLICANT_ID = "77777777-7777-7777-7777-777777777777";

const IN_REVIEW_WORKFLOW: OfficeApplicantWorkflow = {
  status: "in_review",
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
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={IN_REVIEW_WORKFLOW} history={[]} />);

    expect(screen.getByText("In Prüfung")).toBeInTheDocument();
    expect(screen.getByText(/Letzte Änderung:/)).toBeInTheDocument();
  });

  test("shows the clarification reason when present", () => {
    const workflow: OfficeApplicantWorkflow = { ...IN_REVIEW_WORKFLOW, clarificationReason: "Bitte Ausweis nachreichen" };
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={workflow} history={[]} />);

    expect(screen.getByText("Rückfragegrund:")).toBeInTheDocument();
    expect(screen.getByText("Bitte Ausweis nachreichen")).toBeInTheDocument();
  });

  test("does not show a clarification reason block when there is none", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={IN_REVIEW_WORKFLOW} history={[]} />);

    expect(screen.queryByText("Rückfragegrund:")).not.toBeInTheDocument();
  });

  test("renders the action valid for the current state", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={IN_REVIEW_WORKFLOW} history={[]} />);

    expect(screen.getByRole("button", { name: "Rückfrage erforderlich" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Freigeben" })).toBeInTheDocument();
  });

  test("no Verlauf block when history is empty", () => {
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={IN_REVIEW_WORKFLOW} history={[]} />);

    expect(screen.queryByText("Verlauf")).not.toBeInTheDocument();
  });

  test("renders every history event, oldest first, with reasons where present", () => {
    const history: OfficeWorkflowEvent[] = [
      {
        eventId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        fromStatus: null,
        toStatus: "submitted",
        changedBy: null,
        reason: null,
        createdAt: "2026-08-01T10:00:00Z",
      },
      {
        eventId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        fromStatus: "submitted",
        toStatus: "in_review",
        changedBy: "88888888-8888-8888-8888-888888888888",
        reason: null,
        createdAt: "2026-08-02T12:00:00Z",
      },
      {
        eventId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        fromStatus: "in_review",
        toStatus: "clarification_required",
        changedBy: "88888888-8888-8888-8888-888888888888",
        reason: "Bitte Ausweis nachreichen",
        createdAt: "2026-08-03T09:00:00Z",
      },
    ];
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={IN_REVIEW_WORKFLOW} history={history} />);

    expect(screen.getByText("Verlauf")).toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Eingereicht");
    expect(items[1]).toHaveTextContent("Eingereicht → In Prüfung");
    expect(items[2]).toHaveTextContent("In Prüfung → Rückfrage erforderlich");
    expect(items[2]).toHaveTextContent("Bitte Ausweis nachreichen");
  });

  test("the terminal export_ready state renders no workflow-transition buttons, only Exportieren (Ticket 5.13.6)", () => {
    const workflow: OfficeApplicantWorkflow = { ...IN_REVIEW_WORKFLOW, status: "export_ready" };
    render(<ApplicantWorkflowSection applicantId={APPLICANT_ID} workflow={workflow} history={[]} />);

    expect(screen.getByText("Exportbereit")).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Exportieren" })).toBeInTheDocument();
  });
});
