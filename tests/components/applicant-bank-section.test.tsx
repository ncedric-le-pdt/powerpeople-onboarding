// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantBankSection } from "@/components/office/applicant-bank-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantBankSection", () => {
  test("renders the 'Bank' heading, the account holder and the full IBAN in groups of four", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByRole("heading", { name: "Bank" })).toBeInTheDocument();
    expect(screen.getByText("Kontoinhaber")).toBeInTheDocument();
    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("IBAN")).toBeInTheDocument();
    expect(screen.getByText("DE89 3704 0044 0532 0130 00")).toBeInTheDocument();
  });

  test("contains neither the Steuer-ID nor the Sozialversicherungsnummer", () => {
    const { container } = render(<ApplicantBankSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.queryByText("Steuer-ID")).not.toBeInTheDocument();
    expect(screen.queryByText("Sozialversicherungsnummer")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("12345678901");
    expect(container.textContent).not.toContain("65170839J003");
  });

  test("a missing IBAN and a missing account holder show 'Nicht angegeben'", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ iban: null, accountHolder: null })} />);

    expect(screen.getAllByText("Nicht angegeben")).toHaveLength(2);
  });

  test("renders the Bearbeiten slot next to the heading when one is supplied", () => {
    render(
      <ApplicantBankSection detail={buildOfficeApplicantDetail()} headerAction={<button type="button">Bearbeiten</button>} />,
    );

    expect(screen.getByRole("button", { name: "Bearbeiten" })).toBeInTheDocument();
  });
});
