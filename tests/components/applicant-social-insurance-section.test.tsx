// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantSocialInsuranceSection } from "@/components/office/applicant-social-insurance-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantSocialInsuranceSection", () => {
  test("renders the full Sozialversicherungsnummer (deliberately unmasked for Office) and the insurance fields", () => {
    render(<ApplicantSocialInsuranceSection detail={buildOfficeApplicantDetail({ socialSecurityNumber: "65170839J003" })} />);

    expect(screen.getByRole("heading", { name: "Versicherung" })).toBeInTheDocument();
    expect(screen.getByText("Sozialversicherungsnummer")).toBeInTheDocument();
    expect(screen.getByText("65170839J003")).toBeInTheDocument();
    expect(screen.getByText("Versicherungsart")).toBeInTheDocument();
    expect(screen.getByText("Gesetzlich versichert")).toBeInTheDocument();
    expect(screen.getByText("Versicherungsstatus")).toBeInTheDocument();
    expect(screen.getByText("Selbst versichert")).toBeInTheDocument();
    expect(screen.getByText("Krankenkasse")).toBeInTheDocument();
    expect(screen.getByText("AOK")).toBeInTheDocument();
  });

  test("the section is headed Versicherung, never Sozialversicherung, while the number keeps its own label", () => {
    render(<ApplicantSocialInsuranceSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.queryByRole("heading", { name: "Sozialversicherung" })).not.toBeInTheDocument();
    expect(screen.getByText("Sozialversicherungsnummer", { selector: "dt" })).toBeInTheDocument();
  });

  test("historical NULL values show 'Nicht angegeben'", () => {
    render(
      <ApplicantSocialInsuranceSection
        detail={buildOfficeApplicantDetail({
          socialSecurityNumber: null,
          insuranceType: null,
          insuranceStatus: null,
          providerName: null,
        })}
      />,
    );

    expect(screen.getAllByText("Nicht angegeben")).toHaveLength(4);
  });

  test("contains no tax or bank data", () => {
    const { container } = render(<ApplicantSocialInsuranceSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.queryByText("Steuer-ID")).not.toBeInTheDocument();
    expect(screen.queryByText("IBAN")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("•••••••8901");
  });
});
