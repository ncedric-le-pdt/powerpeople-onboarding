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
    render(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: true,
          residencePermitValidUntil: null,
          workPermitValidUntil: null,
        })}
      />,
    );

    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();
    expect(screen.queryByText("Arbeitserlaubnis gültig bis")).not.toBeInTheDocument();
  });

  test("permit rows are omitted for a still-undetermined (null) EU status", () => {
    render(<ApplicantAdditionalInfoSection detail={buildOfficeApplicantDetail({ isEuCitizen: null })} />);

    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();
  });

  test("residence permit date row appears only when a value exists, for a confirmed non-EU applicant", () => {
    const { rerender } = render(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: false,
          residencePermitValidUntil: null,
          workPermitValidUntil: null,
        })}
      />,
    );
    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();

    rerender(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: false,
          residencePermitValidUntil: "2028-01-01",
          workPermitValidUntil: null,
        })}
      />,
    );
    expect(screen.getByText("Aufenthaltstitel gültig bis")).toBeInTheDocument();
    expect(screen.getByText("01.01.2028")).toBeInTheDocument();
    expect(screen.queryByText("Arbeitserlaubnis gültig bis")).not.toBeInTheDocument();
  });

  test("work permit date row appears independently of the residence permit date row", () => {
    render(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: false,
          residencePermitValidUntil: null,
          workPermitValidUntil: "2028-06-15",
        })}
      />,
    );

    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();
    expect(screen.getByText("Arbeitserlaubnis gültig bis")).toBeInTheDocument();
    expect(screen.getByText("15.06.2028")).toBeInTheDocument();
  });

  test("both permit date rows appear together when both are supplied", () => {
    render(
      <ApplicantAdditionalInfoSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: false,
          residencePermitValidUntil: "2028-01-01",
          workPermitValidUntil: "2028-06-15",
        })}
      />,
    );

    expect(screen.getByText("Aufenthaltstitel gültig bis")).toBeInTheDocument();
    expect(screen.getByText("Arbeitserlaubnis gültig bis")).toBeInTheDocument();
  });
});
