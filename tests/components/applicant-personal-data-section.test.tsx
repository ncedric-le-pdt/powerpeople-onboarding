// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantPersonalDataSection } from "@/components/office/applicant-personal-data-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantPersonalDataSection", () => {
  test("renders every field with German-formatted date and enum labels", () => {
    render(<ApplicantPersonalDataSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Anna")).toBeInTheDocument();
    expect(screen.getByText("Muster")).toBeInTheDocument();
    expect(screen.getByText("15.05.1990")).toBeInTheDocument();
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Weiblich")).toBeInTheDocument();
    expect(screen.getByText("Ledig")).toBeInTheDocument();
  });

  test("a legacy English gender/marital-status value is resolved to its German label", () => {
    render(<ApplicantPersonalDataSection detail={buildOfficeApplicantDetail({ gender: "female", maritalStatus: "married" })} />);

    expect(screen.getByText("Weiblich")).toBeInTheDocument();
    expect(screen.getByText("Verheiratet")).toBeInTheDocument();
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
          gender: null,
          maritalStatus: null,
        })}
      />,
    );

    expect(screen.getAllByText("Nicht angegeben")).toHaveLength(8);
  });
});
