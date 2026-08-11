// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantStatusBadge } from "@/components/office/applicant-status-badge";
import { APPLICANT_STATUS_LABELS } from "@/lib/office/applicant-labels";
import type { OfficeApplicantStatus } from "@/lib/office/applicants-list-service";

describe("ApplicantStatusBadge", () => {
  test.each(Object.entries(APPLICANT_STATUS_LABELS))("renders the German label for %s", (status, label) => {
    render(<ApplicantStatusBadge status={status as OfficeApplicantStatus} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  test("never renders the raw enum value to the user", () => {
    render(<ApplicantStatusBadge status="in_progress" />);
    expect(screen.queryByText("in_progress")).not.toBeInTheDocument();
  });
});
