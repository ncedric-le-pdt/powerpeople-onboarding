import { describe, expect, test } from "vitest";
import { buildCrossCheck } from "@/lib/lohn/cross-check";
import {
  buildCanonicalTargets,
  targetsAlreadyCurrent,
  type PpExportFields,
} from "@/lib/zvoove/outbound/canonicalize";

const FIELDS: PpExportFields = {
  dateOfBirth: "1990-05-17",
  placeOfBirth: "Mannheim",
  email: "anna@example.invalid",
  contactPhone: "+49 621 123456",
  street: "Hauptstraße",
  houseNumber: "12a",
  addressAddition: "Hinterhaus",
  postalCode: "68159",
  city: "Mannheim",
  country: "Deutschland",
  iban: "DE89370400440532013000",
  workPermitValidUntil: "2030-01-31",
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Frau",
  gender: "Weiblich",
  maritalStatus: "Ledig",
};

function row(result: ReturnType<typeof buildCrossCheck>, label: string) {
  const found = result.groups.flatMap((g) => g.rows).find((r) => r.label === label);
  if (!found) throw new Error(`row ${label} missing`);
  return found;
}

describe("buildCrossCheck", () => {
  test("shows exactly the exported fields, grouped", () => {
    const result = buildCrossCheck(FIELDS, "candidate", false);
    expect(result.groups.map((g) => g.key)).toEqual(["person", "contact", "address", "bank", "permit"]);
    const labels = result.groups.flatMap((g) => g.rows.map((r) => r.label));
    expect(labels).toEqual([
      "Geburtsdatum",
      "Geburtsort",
      "Geburtsland",
      "Staatsangehörigkeit",
      "Anrede",
      "Geschlecht",
      "Familienstand",
      "E-Mail",
      "Telefon",
      "Straße und Hausnummer",
      "Postleitzahl",
      "Ort",
      "Land",
      "IBAN",
      "Arbeitserlaubnis gültig bis",
    ]);
    // Nothing the export does not transfer (employment, tax id, SSN) is shown.
    expect(labels.join(" ")).not.toMatch(/Steuer|Sozialversicherung|Beschäftigung/);
    expect(result.exportBlocked).toBe(false);
  });

  test("the transferred column mirrors the export's own canonical targets", () => {
    const result = buildCrossCheck(FIELDS, "candidate", false);
    expect(row(result, "Geburtsdatum")).toMatchObject({ powerpeople: "17.05.1990", sent: "17.05.1990" });
    expect(row(result, "Straße und Hausnummer").sent).toBe("Hauptstraße 12a, Hinterhaus");
    expect(row(result, "IBAN")).toMatchObject({ powerpeople: "DE89 3704 0044 0532 0130 00", sent: "DE89 3704 0044 0532 0130 00" });
    expect(row(result, "Land").sent).toBe("Deutschland (DE)");
    expect(row(result, "Anrede")).toMatchObject({ powerpeople: "Frau", sent: "Mrs" });
    expect(row(result, "Geschlecht").sent).toBe("Weiblich");
    expect(row(result, "Familienstand").sent).toBe("Ledig / Sonstiges");
    expect(row(result, "Arbeitserlaubnis gültig bis").sent).toBe("31.01.2030");
  });

  test("Ledig reads identically on both sides — the relabelling to Ledig / Sonstiges causes no false difference", () => {
    const result = buildCrossCheck(FIELDS, "candidate", false);
    const marital = row(result, "Familienstand");
    expect(marital.powerpeople).toBe("Ledig / Sonstiges");
    expect(marital.sent).toBe(marital.powerpeople);
    const married = row(buildCrossCheck({ ...FIELDS, maritalStatus: "Verheiratet" }, "candidate", false), "Familienstand");
    expect(married.sent).toBe(married.powerpeople);
  });

  test("canonical comparison is unchanged by the label: stored Ledig still equals Zvoove NotMarried, and differs from Married", () => {
    const built = buildCanonicalTargets({ ...FIELDS, maritalStatus: "Ledig" });
    expect(built.success).toBe(true);
    if (!built.success) return;
    expect(built.targets.maritalStatus).toBe("NotMarried");
    // Compare the Familienstand target alone (the other targets are irrelevant here).
    const marital = { maritalStatus: built.targets.maritalStatus };
    expect(targetsAlreadyCurrent(marital, { maritalStatus: "NotMarried" })).toBe(true);
    expect(targetsAlreadyCurrent(marital, { maritalStatus: "Married" })).toBe(false);
    // The display label is presentation only: it is not what is compared.
    expect(targetsAlreadyCurrent(marital, { maritalStatus: "Ledig / Sonstiges" })).toBe(false);
  });

  test("a historical Geschieden is shown as Geschieden and, as before, not transferred", () => {
    const marital = row(buildCrossCheck({ ...FIELDS, maritalStatus: "Geschieden" }, "candidate", false), "Familienstand");
    expect(marital.powerpeople).toBe("Geschieden");
    expect(marital.sent).toBeNull();
  });

  test("a value without a proven mapping is shown but not transferred", () => {
    const result = buildCrossCheck({ ...FIELDS, gender: "Keine Angabe", maritalStatus: "Geschieden" }, "candidate", false);
    expect(row(result, "Geschlecht")).toMatchObject({ powerpeople: "Keine Angabe", sent: null });
    expect(row(result, "Familienstand")).toMatchObject({ powerpeople: "Geschieden", sent: null });
  });

  test("Herr is transferred as Mr", () => {
    expect(row(buildCrossCheck({ ...FIELDS, salutation: "Herr", gender: "Männlich" }, "candidate", false), "Anrede")).toMatchObject({
      powerpeople: "Herr",
      sent: "Mr",
    });
  });

  test("a historical NULL Anrede stays empty on both sides and does not block the export", () => {
    const result = buildCrossCheck({ ...FIELDS, salutation: null }, "candidate", false);
    expect(row(result, "Anrede")).toMatchObject({ powerpeople: null, sent: null });
    expect(result.exportBlocked).toBe(false);
    // Gender behavior is independent of Anrede.
    expect(row(result, "Geschlecht").sent).toBe("Weiblich");
  });

  test("an Anrede without a proven mapping is shown but not transferred", () => {
    expect(row(buildCrossCheck({ ...FIELDS, salutation: "Divers" }, "candidate", false), "Anrede")).toMatchObject({
      powerpeople: "Divers",
      sent: null,
    });
  });

  test("street is transferred only when street AND house number exist", () => {
    const result = buildCrossCheck({ ...FIELDS, houseNumber: null }, "candidate", false);
    expect(row(result, "Straße und Hausnummer").sent).toBeNull();
    expect(row(result, "Straße und Hausnummer").powerpeople).not.toBeNull();
  });

  test("the work permit date is never transferred for an employee", () => {
    const result = buildCrossCheck(FIELDS, "employee", false);
    expect(row(result, "Arbeitserlaubnis gültig bis")).toMatchObject({
      powerpeople: "31.01.2030",
      sent: null,
      note: expect.stringContaining("Mitarbeiter"),
    });
  });

  test("an explicitly non-EU applicant keeps the Aufenthalt group, even without a permit date", () => {
    const withDate = buildCrossCheck(FIELDS, "candidate", false);
    const permit = withDate.groups.find((g) => g.key === "permit");
    expect(permit?.title).toBe("Aufenthalt");
    expect(permit?.rows.map((r) => r.label)).toEqual(["Arbeitserlaubnis gültig bis"]);

    const withoutDate = buildCrossCheck({ ...FIELDS, workPermitValidUntil: null }, "candidate", false);
    expect(withoutDate.groups.find((g) => g.key === "permit")?.rows).toEqual([
      { label: "Arbeitserlaubnis gültig bis", powerpeople: null, sent: null, note: undefined },
    ]);
  });

  test.each([
    ["EU (true)", true],
    ["undetermined (null)", null],
  ])("%s has no Aufenthalt group and no Arbeitserlaubnis row, other groups unchanged", (_name, isEuCitizen) => {
    for (const resourceType of ["candidate", "employee", null] as const) {
      const result = buildCrossCheck(FIELDS, resourceType, isEuCitizen);
      const baseline = buildCrossCheck(FIELDS, resourceType, false);

      expect(result.groups.map((g) => g.key)).toEqual(["person", "contact", "address", "bank"]);
      expect(result.groups.map((g) => g.title)).not.toContain("Aufenthalt");
      expect(result.groups.flatMap((g) => g.rows.map((r) => r.label))).not.toContain("Arbeitserlaubnis gültig bis");
      expect(result.groups).toEqual(baseline.groups.filter((g) => g.key !== "permit"));
      expect(result.exportBlocked).toBe(baseline.exportBlocked);
    }
  });

  test("an invalid IBAN or unmappable country marks the export as blocked and sends nothing", () => {
    const badIban = buildCrossCheck({ ...FIELDS, iban: "DE00 0000" }, "candidate", false);
    expect(badIban.exportBlocked).toBe(true);
    expect(row(badIban, "IBAN").sent).toBeNull();

    const badCountry = buildCrossCheck({ ...FIELDS, nationality: "Atlantis" }, "candidate", false);
    expect(badCountry.exportBlocked).toBe(true);
  });

  test("empty fields show as empty on both sides", () => {
    const empty = buildCrossCheck(
      { ...FIELDS, placeOfBirth: null, contactPhone: "  ", iban: null, workPermitValidUntil: null },
      "candidate",
      false,
    );
    expect(row(empty, "Geburtsort")).toMatchObject({ powerpeople: null, sent: null });
    expect(row(empty, "Telefon")).toMatchObject({ powerpeople: null, sent: null });
    expect(row(empty, "IBAN")).toMatchObject({ powerpeople: null, sent: null });
  });
});
