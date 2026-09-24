// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantEmploymentSection } from "@/components/office/applicant-employment-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantEmploymentSection", () => {
  test("renders current status (via the shared list-page label map) and employment-type labels", () => {
    render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Beschäftigt")).toBeInTheDocument();
    expect(screen.getByText("Vollzeit")).toBeInTheDocument();
    expect(screen.getByText("01.01.2027")).toBeInTheDocument();
  });

  // Launch-critical Office UI ticket: display-only removal. The
  // underlying fields (detail.weeklyHours/detail.employmentPriority)
  // are still loaded and typed on OfficeApplicantDetail — only their
  // Office detail-page rows are gone. Values chosen (weeklyHours="40",
  // employmentPriority="primary") are the fixture's own defaults, whose
  // rendered label ("Hauptbeschäftigung") must not leak anywhere on the
  // page as a side effect of removing its row.
  test("'Gewünschte Wochenstunden' and 'Haupt- oder Nebenbeschäftigung' no longer render", () => {
    render(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({ weeklyHours: "40", employmentPriority: "primary" })}
      />,
    );

    expect(screen.queryByText("Gewünschte Wochenstunden")).not.toBeInTheDocument();
    expect(screen.queryByText("Haupt- oder Nebenbeschäftigung")).not.toBeInTheDocument();
    expect(screen.queryByText("40")).not.toBeInTheDocument();
    expect(screen.queryByText("Hauptbeschäftigung")).not.toBeInTheDocument();
  });

  test("other Beschäftigung rows still render after the two removals", () => {
    render(<ApplicantEmploymentSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Aktueller Status")).toBeInTheDocument();
    expect(screen.getByText("Art der Beschäftigung")).toBeInTheDocument();
    expect(screen.getByText("Gewünschter Eintrittstermin")).toBeInTheDocument();
    expect(screen.getByText("Nebenbeschäftigung")).toBeInTheDocument();
  });

  test("'Sonstiger Status' only appears when current_status is 'other'", () => {
    const { rerender } = render(
      <ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ currentStatus: "employed" })} />,
    );
    expect(screen.queryByText("Sonstiger Status")).not.toBeInTheDocument();

    rerender(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({ currentStatus: "other", otherCurrentStatus: "Selbstständig" })}
      />,
    );
    expect(screen.getByText("Sonstiger Status")).toBeInTheDocument();
    expect(screen.getByText("Selbstständig")).toBeInTheDocument();
  });

  test("secondary-employment detail rows only appear when hasSecondaryEmployment is true", () => {
    render(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({ hasSecondaryEmployment: false })}
      />,
    );
    expect(screen.queryByText("Art der Nebenbeschäftigung")).not.toBeInTheDocument();
  });

  test("secondary-employment type and 'other' free text appear when applicable", () => {
    render(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "other",
          secondaryEmploymentOther: "Kellnern",
        })}
      />,
    );

    expect(screen.getByText("Art der Nebenbeschäftigung")).toBeInTheDocument();
    expect(screen.getByText("Sonstiges")).toBeInTheDocument();
    expect(screen.getByText("Sonstige Nebenbeschäftigung")).toBeInTheDocument();
    expect(screen.getByText("Kellnern")).toBeInTheDocument();
  });

  test("'Ausbildungsbetrieb' only appears for an apprentice", () => {
    const { rerender } = render(
      <ApplicantEmploymentSection detail={buildOfficeApplicantDetail({ currentStatus: "employed" })} />,
    );
    expect(screen.queryByText("Ausbildungsbetrieb")).not.toBeInTheDocument();

    rerender(
      <ApplicantEmploymentSection
        detail={buildOfficeApplicantDetail({ currentStatus: "apprentice", apprenticeshipCompanyName: "Muster GmbH" })}
      />,
    );
    expect(screen.getByText("Ausbildungsbetrieb")).toBeInTheDocument();
    expect(screen.getByText("Muster GmbH")).toBeInTheDocument();
  });
});
