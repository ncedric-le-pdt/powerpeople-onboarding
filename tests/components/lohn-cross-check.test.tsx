// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { LohnCrossCheck } from "@/components/lohn/lohn-cross-check";
import { buildCrossCheck } from "@/lib/lohn/cross-check";

const FIELDS = {
  dateOfBirth: "1990-05-17",
  placeOfBirth: "Mannheim",
  email: "anna@example.invalid",
  contactPhone: null,
  street: "Hauptstraße",
  houseNumber: "12",
  addressAddition: null,
  postalCode: "68159",
  city: "Mannheim",
  country: "Deutschland",
  iban: "DE89370400440532013000",
  workPermitValidUntil: null,
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Herr",
  gender: "Keine Angabe",
  maritalStatus: "Ledig",
};

describe("LohnCrossCheck", () => {
  test("renders every group with PowerPeople and transferred columns", () => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", false)} />);

    for (const title of ["Persönliche Daten", "Kontakt", "Adresse", "Bankverbindung", "Aufenthalt"]) {
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    }
    expect(screen.getAllByText("An Zvoove übertragen").length).toBe(5);
    expect(screen.getByRole("row", { name: /Arbeitserlaubnis gültig bis/ })).toBeInTheDocument();
    expect(screen.getAllByText("Hauptstraße 12", { selector: "td" })).toHaveLength(2);
    expect(screen.getByText("DE89 3704 0044 0532 0130 00", { selector: "td.font-medium" })).toBeInTheDocument();
  });

  test.each([
    ["EU", true],
    ["undetermined", null],
  ])("a result built for an %s applicant renders no Aufenthalt block, the other groups remain", (_name, isEuCitizen) => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", isEuCitizen)} />);

    for (const title of ["Persönliche Daten", "Kontakt", "Adresse", "Bankverbindung"]) {
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    }
    expect(screen.queryByRole("heading", { name: "Aufenthalt" })).toBeNull();
    expect(screen.queryByText(/Arbeitserlaubnis/)).toBeNull();
    expect(screen.getAllByText("An Zvoove übertragen").length).toBe(4);
  });

  test("shows Anrede as PowerPeople Herr next to the transferred Mr", () => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", false)} />);
    const row = screen.getByRole("row", { name: /Anrede/ });
    expect(row).toHaveTextContent("Herr");
    expect(row).toHaveTextContent("Mr");
  });

  test("a historical applicant without Anrede renders empty cells", () => {
    render(<LohnCrossCheck result={buildCrossCheck({ ...FIELDS, salutation: null }, "candidate", false)} />);
    const row = screen.getByRole("row", { name: /Anrede/ });
    expect(row).not.toHaveTextContent(/Herr|Frau|Mr|Mrs/);
  });

  test("explains a value that is held but not transferred", () => {
    render(<LohnCrossCheck result={buildCrossCheck(FIELDS, "candidate", false)} />);
    expect(screen.getByText("Keine Angabe")).toBeInTheDocument();
    expect(screen.getAllByText("Wird nicht übertragen; der Zvoove-Wert bleibt unverändert.").length).toBeGreaterThan(0);
  });

  test("warns when the export itself would currently refuse the applicant", () => {
    render(<LohnCrossCheck result={buildCrossCheck({ ...FIELDS, iban: "DE00" }, "candidate", false)} />);
    expect(screen.getByRole("status")).toHaveTextContent("nicht vollständig exportiert");
  });
});
