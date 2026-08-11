// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplicantAddressSection } from "@/components/office/applicant-address-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";

describe("ApplicantAddressSection", () => {
  test("renders email, street/house number/postal code/city/country, and phone", () => {
    render(<ApplicantAddressSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("anna@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("Musterstraße")).toBeInTheDocument();
    expect(screen.getByText("12a")).toBeInTheDocument();
    expect(screen.getByText("10115")).toBeInTheDocument();
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Deutschland")).toBeInTheDocument();
    expect(screen.getByText("+49 151 23456789")).toBeInTheDocument();
  });

  test("a missing address addition renders the not-specified placeholder", () => {
    render(<ApplicantAddressSection detail={buildOfficeApplicantDetail({ addressAddition: null })} />);

    expect(screen.getByText("Nicht angegeben")).toBeInTheDocument();
  });
});
