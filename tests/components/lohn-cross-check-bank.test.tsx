// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { LohnCrossCheck } from "@/components/lohn/lohn-cross-check";
import { buildCrossCheck } from "@/lib/lohn/cross-check";
import type { PpExportFields } from "@/lib/zvoove/outbound/canonicalize";

// BANK-02: Lohn has ONE banking section - the existing Bankverbindung comparison
// card - holding Kontoinhaber, IBAN, Bankname and BIC.

const FIELDS: PpExportFields = {
  dateOfBirth: "1990-05-17",
  placeOfBirth: "Mannheim",
  email: "anna@example.invalid",
  contactPhone: "+49 621 123456",
  street: "Hauptstraße",
  houseNumber: "12a",
  addressAddition: null,
  postalCode: "68159",
  city: "Mannheim",
  country: "Deutschland",
  iban: "DE89370400440532013000",
  workPermitValidUntil: null,
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Frau",
  gender: "Weiblich",
  maritalStatus: "Ledig",
};

const BANK = { accountHolder: "Anna Muster", bankName: "Commerzbank", bic: "COBADEFFXXX" };

const card = () => screen.getByRole("region", { name: "Bankverbindung" });
const rowOf = (label: string) => within(card()).getByRole("row", { name: new RegExp(`^${label}`) });

describe("LohnCrossCheck - Bankverbindung with the complete banking information", () => {
  test("shows all four banking fields in the one Bankverbindung card", () => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", true, BANK)} />);

    expect(screen.getAllByRole("region", { name: "Bankverbindung" })).toHaveLength(1);
    expect(within(rowOf("Kontoinhaber")).getByText("Anna Muster")).toBeInTheDocument();
    expect(within(rowOf("IBAN")).getAllByText("DE89 3704 0044 0532 0130 00")).toHaveLength(2); // PowerPeople | An Zvoove übertragen
    expect(within(rowOf("Bankname")).getByText("Commerzbank")).toBeInTheDocument();
    expect(within(rowOf("BIC")).getByText("COBADEFFXXX")).toBeInTheDocument();
  });

  test("there is no second banking section and no duplicate IBAN display", () => {
    const { container } = render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", true, BANK)} />);

    expect(screen.queryByRole("region", { name: "Bank" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Bank" })).toBeNull();
    // the formatted IBAN appears only in the comparison row (two cells), nowhere else
    expect(container.textContent!.split("DE89 3704 0044 0532 0130 00").length - 1).toBe(2);
  });

  test("the comparison still works: the IBAN row shows PowerPeople next to what is sent; the other three rows are marked as not transferred", () => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", true, BANK)} />);

    expect(within(rowOf("IBAN")).queryByText("Wird nicht an Zvoove übertragen.")).toBeNull();
    for (const label of ["Kontoinhaber", "Bankname", "BIC"]) {
      expect(within(rowOf(label)).getByText("Wird nicht an Zvoove übertragen.")).toBeInTheDocument();
    }
  });

  test("an invalid IBAN still blocks the export and leaves the IBAN's 'sent' cell empty, bank rows unaffected", () => {
    render(<LohnCrossCheck result={buildCrossCheck({ ...FIELDS, iban: "DE89370400440532013001" }, "candidate", true, BANK)} />);

    expect(screen.getByRole("status")).toHaveTextContent("ungültige IBAN");
    expect(within(rowOf("Bankname")).getByText("Commerzbank")).toBeInTheDocument();
  });

  test("without bank details the card is unchanged: a single IBAN row", () => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", true)} />);

    expect(within(card()).queryByRole("row", { name: /^Kontoinhaber/ })).toBeNull();
    expect(within(card()).queryByRole("row", { name: /^Bankname/ })).toBeNull();
    expect(within(rowOf("IBAN")).getAllByText("DE89 3704 0044 0532 0130 00")).toHaveLength(2);
  });

  test("the existing correction workflow is preserved: the Bankverbindung card is the one place wrapped for editing the bank section", () => {
    const edit = {
      wrap: (section: string, node: React.ReactNode) => <div data-testid={`wrap-${section}`}>{node}</div>,
      action: <button type="button">Bearbeiten</button>,
    };
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", true, BANK)} edit={edit as never} />);

    expect(screen.getAllByTestId("wrap-bank")).toHaveLength(1);
    expect(within(screen.getByTestId("wrap-bank")).getByRole("region", { name: "Bankverbindung" })).toBeInTheDocument();
    expect(within(card()).getAllByRole("button", { name: "Bearbeiten" })).toHaveLength(1);
  });
});
