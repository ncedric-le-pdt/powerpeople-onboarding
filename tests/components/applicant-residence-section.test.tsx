// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantResidenceSection } from "@/components/office/applicant-residence-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

// Exact value of the EU-Bürger row (DetailRow: <div><dt/><dd/></div>).
function euValue(): string | null {
  return screen.getByText("EU-Bürger", { selector: "dt" }).nextElementSibling?.textContent ?? null;
}

describe("ApplicantResidenceSection", () => {
  test("an EU citizen shows EU-Bürger 'Ja' and no permit rows", () => {
    render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: true, residencePermitValidUntil: null, workPermitValidUntil: null })}
      />,
    );

    expect(screen.getByRole("heading", { name: "Aufenthalt" })).toBeInTheDocument();
    expect(euValue()).toBe("Ja");
    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();
    expect(screen.queryByText("Arbeitserlaubnis gültig bis")).not.toBeInTheDocument();
  });

  test("a non-EU applicant shows EU-Bürger 'Nein'", () => {
    render(<ApplicantResidenceSection detail={buildOfficeApplicantDetail({ isEuCitizen: false })} />);

    expect(euValue()).toBe("Nein");
  });

  test("a still-undetermined (NULL) EU status shows 'Nicht angegeben' and no permit rows", () => {
    render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: null, residencePermitValidUntil: "2028-01-01" })}
      />,
    );

    expect(euValue()).toBe("Nicht angegeben");
    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();
  });

  test("residence permit date row appears only when a value exists, for a confirmed non-EU applicant", () => {
    const { rerender } = render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, residencePermitValidUntil: null, workPermitValidUntil: null })}
      />,
    );
    expect(screen.queryByText("Aufenthaltstitel gültig bis")).not.toBeInTheDocument();
    expect(screen.queryByText("Arbeitserlaubnis gültig bis")).not.toBeInTheDocument();

    rerender(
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

  test("contains no insurance data any more (moved to Sozialversicherung)", () => {
    render(<ApplicantResidenceSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.queryByText("Versicherungsart")).not.toBeInTheDocument();
    expect(screen.queryByText("Krankenkasse")).not.toBeInTheDocument();
  });
});
