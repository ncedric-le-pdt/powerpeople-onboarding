// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantPersonalDataSection } from "@/components/office/applicant-personal-data-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantPersonalDataSection", () => {
  test("renders every field with German-formatted date and enum labels", () => {
    render(<ApplicantPersonalDataSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Anrede")).toBeInTheDocument();
    expect(screen.getByText("Frau")).toBeInTheDocument();
    expect(screen.getByText("Anna")).toBeInTheDocument();
    expect(screen.getByText("Muster")).toBeInTheDocument();
    expect(screen.getByText("15.05.1990")).toBeInTheDocument();
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Weiblich")).toBeInTheDocument();
    expect(screen.getByText("Ledig / Sonstiges")).toBeInTheDocument();
  });

  test("a historical Geschieden still renders cleanly as Geschieden", () => {
    render(<ApplicantPersonalDataSection detail={buildOfficeApplicantDetail({ maritalStatus: "Geschieden" })} />);

    expect(screen.getByText("Geschieden")).toBeInTheDocument();
  });

  test("a legacy English gender/marital-status value is resolved to its German label", () => {
    render(<ApplicantPersonalDataSection detail={buildOfficeApplicantDetail({ gender: "female", maritalStatus: "married" })} />);

    expect(screen.getByText("Weiblich")).toBeInTheDocument();
    expect(screen.getByText("Verheiratet")).toBeInTheDocument();
  });

  test("a historical applicant without Anrede stays readable with the placeholder", () => {
    render(<ApplicantPersonalDataSection detail={buildOfficeApplicantDetail({ salutation: null })} />);

    expect(screen.getByText("Anrede")).toBeInTheDocument();
    expect(screen.getAllByText("Nicht angegeben")).toHaveLength(1);
    expect(screen.getByText("Anna")).toBeInTheDocument();
  });

  test("missing fields render the not-specified placeholder, never a raw null or empty cell", () => {
    render(
      <ApplicantPersonalDataSection
        detail={buildOfficeApplicantDetail({
          firstName: null,
          lastName: null,
          dateOfBirth: null,
          placeOfBirth: null,
          countryOfBirth: null,
          nationality: null,
          salutation: null,
          gender: null,
          maritalStatus: null,
        })}
      />,
    );

    expect(screen.getAllByText("Nicht angegeben")).toHaveLength(9);
  });
});
