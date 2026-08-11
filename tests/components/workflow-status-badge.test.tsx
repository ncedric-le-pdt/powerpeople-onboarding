// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

const LABELS: Record<OfficeWorkflowStatus, string> = {
  submitted: "Eingereicht",
  in_review: "In Prüfung",
  clarification_required: "Rückfrage erforderlich",
  applicant_corrected: "Bewerber korrigiert",
  approved: "Freigegeben",
  export_ready: "Exportbereit",
};

describe("WorkflowStatusBadge", () => {
  test.each(Object.entries(LABELS))("renders the German label for %s", (status, label) => {
    render(<WorkflowStatusBadge status={status as OfficeWorkflowStatus} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  test("renders a neutral dash for null (no workflow started)", () => {
    render(<WorkflowStatusBadge status={null} />);
    expect(screen.getByText("–")).toBeInTheDocument();
  });
});
