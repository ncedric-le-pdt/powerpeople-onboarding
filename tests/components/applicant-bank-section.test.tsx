// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantBankSection } from "@/components/office/applicant-bank-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantBankSection", () => {
  test("renders the 'Bank' heading, the account holder and the already-masked IBAN", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByRole("heading", { name: "Bank" })).toBeInTheDocument();
    expect(screen.getByText("Kontoinhaber")).toBeInTheDocument();
    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("IBAN")).toBeInTheDocument();
    expect(screen.getByText("••••••••••••••••••3000")).toBeInTheDocument();
  });

  test("contains neither the Steuer-ID nor the Sozialversicherungsnummer", () => {
    const { container } = render(<ApplicantBankSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.queryByText("Steuer-ID")).not.toBeInTheDocument();
    expect(screen.queryByText("Sozialversicherungsnummer")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("•••••••8901");
    expect(container.textContent).not.toContain("65170839J003");
  });

  test("never renders a raw IBAN value", () => {
    // The component only ever receives ibanMasked — there is no `iban`
    // prop for a raw value to leak through even by mistake.
    const { container } = render(<ApplicantBankSection detail={buildOfficeApplicantDetail()} />);

    expect(container.textContent).not.toContain("DE89370400440532013000");
  });

  test("a missing IBAN keeps the existing masked placeholder, a missing account holder shows 'Nicht angegeben'", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ ibanMasked: "–", accountHolder: null })} />);

    expect(screen.getByText("–")).toBeInTheDocument();
    expect(screen.getByText("Nicht angegeben")).toBeInTheDocument();
  });
});
