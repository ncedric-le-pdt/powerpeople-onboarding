// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantResidenceSection } from "@/components/office/applicant-residence-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantResidenceSection", () => {
  test("never renders an EU-Bürger row, whatever the derived EU status", () => {
    for (const isEuCitizen of [true, false, null]) {
      const { container, unmount } = render(
        <ApplicantResidenceSection
          detail={buildOfficeApplicantDetail({ isEuCitizen, residencePermitValidUntil: "2028-01-01" })}
        />,
      );
      expect(container).not.toHaveTextContent("EU-Bürger");
      unmount();
    }
  });

  test("an EU citizen renders no Aufenthalt section at all", () => {
    const { container } = render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: true, residencePermitValidUntil: "2028-01-01", workPermitValidUntil: "2028-06-15" })}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  test("a still-undetermined (NULL) EU status renders no Aufenthalt section and no permit rows", () => {
    const { container } = render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: null, residencePermitValidUntil: "2028-01-01" })}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  test("a non-EU applicant without any permit date renders no Aufenthalt section", () => {
    const { container } = render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, residencePermitValidUntil: null, workPermitValidUntil: null })}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  test("residence permit date row appears only when a value exists, for a confirmed non-EU applicant", () => {
    render(
      <ApplicantResidenceSection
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
      <ApplicantResidenceSection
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
      <ApplicantResidenceSection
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

  test("contains no insurance data any more (moved to Versicherung)", () => {
    render(<ApplicantResidenceSection detail={buildOfficeApplicantDetail({ isEuCitizen: false, residencePermitValidUntil: "2028-01-01" })} />);

    expect(screen.queryByText("Versicherungsart")).not.toBeInTheDocument();
    expect(screen.queryByText("Krankenkasse")).not.toBeInTheDocument();
  });
});
