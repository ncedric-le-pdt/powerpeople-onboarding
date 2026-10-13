// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";

// The section is a Server Component that reads the server-only bank directory.
vi.mock("server-only", () => ({}));
import { render, screen } from "@testing-library/react";
import { ApplicantBankSection } from "@/components/office/applicant-bank-section";
import { buildOfficeApplicantDetail } from "../helpers/office-applicant-detail-fixture";
import type { StoredBankIdentification } from "@/lib/bank/types";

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

  test("shows Kontoinhaber, IBAN, Bankname and BIC - identified live for an applicant saved before BANK-02", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail()} />);

    expect(screen.getByText("Bankname")).toBeInTheDocument();
    expect(screen.getByText("Commerzbank")).toBeInTheDocument();
    expect(screen.getByText("BIC")).toBeInTheDocument();
    expect(screen.getByText("COBADEFFXXX")).toBeInTheDocument();
  });

  test("shows the identification stored with the IBAN", () => {
    const stored: StoredBankIdentification = {
      status: "identified",
      bankCode: "37040044",
      bankName: "Commerzbank AG (as stored)",
      bic: "COBADEFFXXX",
      directoryVersion: "2026-06-08",
      identifiedAt: "2026-07-01T10:00:00Z",
    };
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ bankIdentification: stored })} />);

    expect(screen.getByText("Commerzbank AG (as stored)")).toBeInTheDocument();
  });

  test("never shows the bank of a different IBAN: a stored identification that no longer matches is ignored", () => {
    const stale: StoredBankIdentification = {
      status: "identified",
      bankCode: "12030000",
      bankName: "Deutsche Kreditbank Berlin",
      bic: "BYLADEM1001",
      directoryVersion: "2026-09-07",
      identifiedAt: "2026-10-01T10:00:00Z",
    };
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ bankIdentification: stale })} />);

    expect(screen.queryByText("Deutsche Kreditbank Berlin")).not.toBeInTheDocument();
    expect(screen.getByText("Commerzbank")).toBeInTheDocument();
  });

  test("a bank without a published BIC says so; an unknown Bankleitzahl is neutral", () => {
    const { rerender } = render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ iban: "DE52600500090123456789" })} />);
    expect(screen.getByText("Nicht veröffentlicht")).toBeInTheDocument();

    rerender(<ApplicantBankSection detail={buildOfficeApplicantDetail({ iban: "DE37999999990123456789" })} />);
    expect(screen.getByText("Bank nicht automatisch erkannt")).toBeInTheDocument();
    expect(screen.queryByText("Nicht veröffentlicht")).not.toBeInTheDocument();
  });

  test("a foreign IBAN shows a neutral value and no invented bank", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ iban: "GB29NWBK60161331926819" })} />);

    expect(screen.getByText("Nicht ermittelt (nur für deutsche IBANs)")).toBeInTheDocument();
    expect(screen.queryByText("Commerzbank")).not.toBeInTheDocument();
  });

  test("without an IBAN the bank rows are neutral dashes", () => {
    render(<ApplicantBankSection detail={buildOfficeApplicantDetail({ iban: null, accountHolder: null })} />);

    expect(screen.getAllByText("–")).toHaveLength(2);
  });
});

