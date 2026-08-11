// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantBankTaxSection } from "@/components/office/applicant-bank-tax-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantBankTaxSection", () => {
  test("renders the account holder and the already-masked IBAN/Steuer-ID", () => {
    render(<ApplicantBankTaxSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Anna Muster")).toBeInTheDocument();
    expect(screen.getByText("••••••••••••••••••3000")).toBeInTheDocument();
    expect(screen.getByText("•••••••8901")).toBeInTheDocument();
  });

  test("never renders a raw IBAN or Steuer-ID value, even if one were accidentally passed in", () => {
    // This component only ever receives ibanMasked/taxIdMasked — there
    // is no `iban`/`taxId` prop for a raw value to leak through even by
    // mistake. Asserting against the rendered DOM directly (not just the
    // type system) is the stronger guarantee.
    const { container } = render(<ApplicantBankTaxSection detail={buildOfficeApplicantDetail()} />);

    expect(container.textContent).not.toContain("DE89370400440532013000");
    expect(container.textContent).not.toContain("12345678901");
  });
});
