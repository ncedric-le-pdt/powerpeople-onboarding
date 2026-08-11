// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantAdditionalInfoSection } from "@/components/office/applicant-additional-info-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantAdditionalInfoSection", () => {
  test("renders insurance type/status labels and provider name", () => {
    render(<ApplicantAdditionalInfoSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Gesetzlich versichert")).toBeInTheDocument();
    expect(screen.getByText("Selbst versichert")).toBeInTheDocument();
    expect(screen.getByText("AOK")).toBeInTheDocument();
  });

  test("permit rows are omitted entirely for an EU citizen", () => {
    render(<ApplicantAdditionalInfoSection detail={buildOfficeApplicantDetail({ isEuCitizen: true })} />);

    expect(screen.queryByText("Gültiger Aufenthaltstitel")).not.toBeInTheDocument();
    expect(screen.queryByText("Gültige Arbeitserlaubnis")).not.toBeInTheDocument();
  });

  test("permit rows are omitted for a still-undetermined (null) EU status", () => {
    render(<ApplicantAdditionalInfoSection detail={buildOfficeApplicantDetail({ isEuCitizen: null })} />);

    expect(screen.queryByText("Gültiger Aufenthaltstitel")).not.toBeInTheDocument();
  });

  test("permit rows appear for a confirmed non-EU applicant, with booleans shown as Ja/Nein", () => {
    render(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: false,
          hasResidencePermit: true,
          hasWorkPermit: false,
        })}
      />,
    );

    expect(screen.getByText("Gültiger Aufenthaltstitel")).toBeInTheDocument();
    expect(screen.getByText("Gültige Arbeitserlaubnis")).toBeInTheDocument();
    expect(screen.getByText("Ja")).toBeInTheDocument();
    expect(screen.getByText("Nein")).toBeInTheDocument();
  });

  test("permit-validity date row only appears when a value actually exists", () => {
    const { rerender } = render(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, permitValidUntil: null })}
      />,
    );
    expect(screen.queryByText("Gültig bis")).not.toBeInTheDocument();

    rerender(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, permitValidUntil: "2028-01-01" })}
      />,
    );
    expect(screen.getByText("Gültig bis")).toBeInTheDocument();
    expect(screen.getByText("01.01.2028")).toBeInTheDocument();
  });
});
