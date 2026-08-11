// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantSubmissionSection } from "@/components/office/applicant-submission-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantSubmissionSection", () => {
  test("booleans are shown as Ja/Nein, never a raw true/false", () => {
    const { container } = render(
      <ApplicantSubmissionSection
        detail={buildOfficeApplicantDetail({
          informationCorrect: true,
          privacyNoticeAcknowledged: true,
          documentAuthenticityConfirmed: false,
        })}
      />,
    );

    expect(screen.getAllByText("Ja")).toHaveLength(2);
    expect(screen.getByText("Nein")).toBeInTheDocument();
    expect(container.textContent).not.toContain("true");
    expect(container.textContent).not.toContain("false");
  });

  test("shows the privacy notice version and confirmation timestamp when present", () => {
    render(
      <ApplicantSubmissionSection
        detail={buildOfficeApplicantDetail({
          privacyNoticeVersion: "v2",
          declarationsConfirmedAt: "2026-08-05T10:00:00Z",
        })}
      />,
    );

    expect(screen.getByText("v2")).toBeInTheDocument();
    expect(screen.getByText("05.08.2026, 12:00")).toBeInTheDocument();
  });

  test("a missing privacy notice version renders the not-specified placeholder", () => {
    render(<ApplicantSubmissionSection detail={buildOfficeApplicantDetail({ privacyNoticeVersion: null })} />);

    expect(screen.getByText("Nicht angegeben")).toBeInTheDocument();
  });
});
