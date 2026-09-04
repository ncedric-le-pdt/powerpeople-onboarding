// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { ApplicantSubmissionSection } from "@/components/office/applicant-submission-section";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantSubmissionSection", () => {
  test("booleans are shown as Ja/Nein, never a raw true/false", () => {
    const { container } = render(
      <ApplicantSubmissionSection
        detail={buildOfficeApplicantDetail({
          informationCorrect: true,
          privacyNoticeAcknowledged: true,
          documentAuthenticityConfirmed: false,
          privacyNoticeVersion: null,
        })}
      />,
    );

    expect(screen.getAllByText("Ja")).toHaveLength(2);
    expect(screen.getAllByText("Nein")).toHaveLength(2);
    expect(container.textContent).not.toContain("true");
    expect(container.textContent).not.toContain("false");
  });

  // Mannheim pilot ticket: the label is "Datenschutz" (was
  // "Datenschutz-Version"), and its value is a Ja/Nein presence check —
  // the raw internal version string (e.g. "draft-v1") must never render,
  // regardless of what's actually stored.
  test("shows Datenschutz as Ja when a privacy notice version is on file, and the confirmation timestamp alongside it", () => {
    render(
      <ApplicantSubmissionSection
        detail={buildOfficeApplicantDetail({
          privacyNoticeVersion: "draft-v1",
          declarationsConfirmedAt: "2026-08-05T10:00:00Z",
        })}
      />,
    );

    expect(screen.getByText("Datenschutz")).toBeInTheDocument();
    expect(screen.getByText("05.08.2026, 12:00")).toBeInTheDocument();
    expect(screen.queryByText("draft-v1")).not.toBeInTheDocument();
    expect(screen.queryByText(/draft/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Datenschutz-Version")).not.toBeInTheDocument();
  });

  test("a missing privacy notice version shows Datenschutz as Nein", () => {
    render(<ApplicantSubmissionSection detail={buildOfficeApplicantDetail({ privacyNoticeVersion: null })} />);

    const label = screen.getByText("Datenschutz");
    const row = label.closest("div")!;
    expect(within(row).getByText("Nein")).toBeInTheDocument();
  });

  test("the underlying privacyNoticeVersion value is never rendered, whatever it is", () => {
    const { container } = render(
      <ApplicantSubmissionSection
        detail={buildOfficeApplicantDetail({ privacyNoticeVersion: "internal-dev-only-marker-v9" })}
      />,
    );

    expect(container.textContent).not.toContain("internal-dev-only-marker-v9");
  });

  test("the real active privacyNoticeVersion is likewise never rendered raw", () => {
    const { container } = render(
      <ApplicantSubmissionSection
        detail={buildOfficeApplicantDetail({ privacyNoticeVersion: PRIVACY_NOTICE_VERSION })}
      />,
    );

    expect(container.textContent).not.toContain(PRIVACY_NOTICE_VERSION);
    expect(screen.getByText("Datenschutz")).toBeInTheDocument();
  });
});
