// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantResidenceSection } from "@/components/office/applicant-residence-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

// Value of a DetailRow (<div><dt/><dd/></div>).
function rowValue(label: string): string | null {
  return screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent ?? null;
}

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

  test("a non-EU applicant without any permit date still shows Aufenthalt, both values 'Nicht angegeben'", () => {
    render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, residencePermitValidUntil: null, workPermitValidUntil: null })}
      />,
    );

    expect(screen.getByRole("heading", { name: "Aufenthalt" })).toBeInTheDocument();
    expect(rowValue("Aufenthaltstitel gültig bis")).toBe("Nicht angegeben");
    expect(rowValue("Arbeitserlaubnis gültig bis")).toBe("Nicht angegeben");
  });

  test("a non-EU applicant with both dates shows both values", () => {
    render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({
          isEuCitizen: false,
          residencePermitValidUntil: "2028-01-01",
          workPermitValidUntil: "2028-06-15",
        })}
      />,
    );

    expect(screen.getByRole("heading", { name: "Aufenthalt" })).toBeInTheDocument();
    expect(rowValue("Aufenthaltstitel gültig bis")).toBe("01.01.2028");
    expect(rowValue("Arbeitserlaubnis gültig bis")).toBe("15.06.2028");
  });

  test("each permit row is filled independently of the other", () => {
    const { rerender } = render(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, residencePermitValidUntil: "2028-01-01", workPermitValidUntil: null })}
      />,
    );
    expect(rowValue("Aufenthaltstitel gültig bis")).toBe("01.01.2028");
    expect(rowValue("Arbeitserlaubnis gültig bis")).toBe("Nicht angegeben");

    rerender(
      <ApplicantResidenceSection
        detail={buildOfficeApplicantDetail({ isEuCitizen: false, residencePermitValidUntil: null, workPermitValidUntil: "2028-06-15" })}
      />,
    );
    expect(rowValue("Aufenthaltstitel gültig bis")).toBe("Nicht angegeben");
    expect(rowValue("Arbeitserlaubnis gültig bis")).toBe("15.06.2028");
  });

  test("contains no insurance data (moved to Versicherung)", () => {
    render(<ApplicantResidenceSection detail={buildOfficeApplicantDetail({ isEuCitizen: false })} />);

    expect(screen.queryByText("Versicherungsart")).not.toBeInTheDocument();
    expect(screen.queryByText("Krankenkasse")).not.toBeInTheDocument();
  });
});
