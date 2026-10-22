// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantTaxSection } from "@/components/office/applicant-tax-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantTaxSection", () => {
  test("renders the 'Steuer' heading and the full Steuer-ID", () => {
    render(<ApplicantTaxSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByRole("heading", { name: "Steuer" })).toBeInTheDocument();
    expect(screen.getByText("Steuer-ID")).toBeInTheDocument();
    expect(screen.getByText("12345678901")).toBeInTheDocument();
  });

  test("contains no bank or social-insurance data", () => {
    const { container } = render(<ApplicantTaxSection detail={buildOfficeApplicantDetail()} />);

    expect(container.textContent).not.toContain("DE89");
    expect(container.textContent).not.toContain("65170839J003");
  });

  test("a missing Steuer-ID shows 'Nicht angegeben'", () => {
    render(<ApplicantTaxSection detail={buildOfficeApplicantDetail({ taxId: null })} />);

    expect(screen.getByText("Nicht angegeben")).toBeInTheDocument();
  });
});

describe("ApplicantTaxSection — Steuer-ID follow-up answer", () => {
  const LABEL = "Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet";
  const valueOf = () => screen.getByText(LABEL).closest("div")!.querySelector("dd")!.textContent;

  test.each([
    [true, "Ja"],
    [false, "Nein"],
    [null, "Nicht angegeben"],
  ])("%s is shown as %s", (answer, text) => {
    render(<ApplicantTaxSection detail={buildOfficeApplicantDetail({ taxIdProvidedToOtherEmployer: answer })} />);
    expect(valueOf()).toBe(text);
  });
});
