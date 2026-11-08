import { describe, test, expect } from "vitest";
import {
  buildCanonicalTargets,
  buildAddressRequest,
  buildStreetAddress,
  canonicalizeCurrent,
  candidateCurrentValues,
  employeeCurrentValues,
  mapGenderToZvoove,
  mapSalutationToZvoove,
  mapMaritalStatusToZvoove,
  resolveZvooveCountryCode,
  targetsAlreadyCurrent,
  type PpExportFields,
} from "@/lib/zvoove/outbound/canonicalize";
import type { ZvooveCandidateFull } from "@/lib/zvoove/outbound/schemas/candidate-full";
import type { ZvooveEmployeeFull } from "@/lib/zvoove/outbound/schemas/employee-full";

function pp(overrides: Partial<PpExportFields> = {}): PpExportFields {
  return {
    dateOfBirth: null,
    placeOfBirth: null,
    email: "applicant@example.invalid",
    contactPhone: null,
    street: null,
    houseNumber: null,
    addressAddition: null,
    postalCode: null,
    city: null,
    country: null,
    iban: null,
    workPermitValidUntil: null,
    countryOfBirth: null,
    nationality: null,
    salutation: null,
    gender: null,
    maritalStatus: null,
    ...overrides,
  };
}

describe("buildStreetAddress", () => {
  test("combines street and house number", () => {
    expect(buildStreetAddress("Baker Street", "10", null)).toBe("Baker Street 10");
  });

  test("appends address addition when present", () => {
    expect(buildStreetAddress("Baker Street", "10", "3rd floor")).toBe("Baker Street 10, 3rd floor");
  });

  test("ignores a blank address addition", () => {
    expect(buildStreetAddress("Baker Street", "10", "  ")).toBe("Baker Street 10");
  });

  test("trims street and house number", () => {
    expect(buildStreetAddress("  Baker Street  ", " 10 ", null)).toBe("Baker Street 10");
  });

  test("does not repeat a house number the street already ends with", () => {
    expect(buildStreetAddress("Meersburger Straße 93", "93", null)).toBe("Meersburger Straße 93");
    expect(buildStreetAddress("Hauptstraße 12a", "12A", null)).toBe("Hauptstraße 12a");
  });

  test("keeps a different house number appended to the street", () => {
    expect(buildStreetAddress("Straße 9", "93", null)).toBe("Straße 9 93");
    expect(buildStreetAddress("Hauptstraße 193", "93", null)).toBe("Hauptstraße 193 93");
  });

  test("drops an address addition that duplicates the full street address", () => {
    expect(buildStreetAddress("Meersburger Straße", "93", "Meersburger Straße 93")).toBe("Meersburger Straße 93");
    expect(buildStreetAddress("Meersburger Straße 93", "93", " meersburger  straße 93 ")).toBe("Meersburger Straße 93");
  });

  test("preserves genuine additions", () => {
    expect(buildStreetAddress("Meersburger Straße", "93", "Whg. 4")).toBe("Meersburger Straße 93, Whg. 4");
    expect(buildStreetAddress("Meersburger Straße 93", "93", "c/o Müller")).toBe("Meersburger Straße 93, c/o Müller");
    expect(buildStreetAddress("Meersburger Straße", "93", "Haus B, 2. OG")).toBe("Meersburger Straße 93, Haus B, 2. OG");
  });

  test("never truncates a genuinely oversized address", () => {
    const result = buildStreetAddress("Sehr lange Musterstraße am Bodensee", "93", "Hinterhaus, 3. Obergeschoss");
    expect(result).toBe("Sehr lange Musterstraße am Bodensee 93, Hinterhaus, 3. Obergeschoss");
    expect(result.length).toBeGreaterThan(42);
  });
});

describe("buildCanonicalTargets", () => {
  test("blank PP values produce no targets at all", () => {
    const result = buildCanonicalTargets(pp({ email: "" as unknown as string }));
    expect(result).toEqual({ success: true, targets: {}, fieldNames: [] });
  });

  test("whitespace-only values are treated as blank", () => {
    const result = buildCanonicalTargets(pp({ dateOfBirth: "   ", contactPhone: "\t" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets.birthDate).toBeUndefined();
      expect(result.targets.address?.phone1).toBeUndefined();
    }
  });

  test("a valid IBAN is normalized into the target", () => {
    const result = buildCanonicalTargets(pp({ iban: "de89 3704 0044 0532 0130 00" }));
    expect(result).toMatchObject({ success: true, targets: { iban: "DE89370400440532013000" } });
  });

  test("an invalid IBAN fails closed", () => {
    const result = buildCanonicalTargets(pp({ iban: "NOT-AN-IBAN" }));
    expect(result).toEqual({ success: false, errorCode: "invalid_iban" });
  });

  test("a valid country name maps to its Iso2Code", () => {
    const result = buildCanonicalTargets(pp({ country: "Deutschland" }));
    expect(result).toMatchObject({ success: true, targets: { address: { countryCode: "DE" } } });
  });

  test("an unmapped country name fails closed", () => {
    const result = buildCanonicalTargets(pp({ country: "Nichtland" }));
    expect(result).toEqual({ success: false, errorCode: "invalid_country_mapping" });
  });

  test("a PP catalog country whose code Zvoove does not accept fails closed as invalid_country_mapping, never reaching request validation", () => {
    // "Taiwan" -> "TW" is a real, exact-match entry in PP's own country
    // catalog (lib/data/countries.ts) — it resolves successfully via
    // getCountryCodeByName, but "TW" is not a member of Zvoove's real
    // Iso2Code enum. This must fail here, at the country-mapping step,
    // not later as a generic zvoove_validation_failed from the request
    // schema.
    const result = buildCanonicalTargets(pp({ country: "Taiwan" }));
    expect(result).toEqual({ success: false, errorCode: "invalid_country_mapping" });
  });

  test("street alone (without house number) never produces a streetAddress target", () => {
    const result = buildCanonicalTargets(pp({ street: "Baker Street" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets.address?.streetAddress).toBeUndefined();
      expect(result.fieldNames).not.toContain("address.streetAddress");
    }
  });

  test("house number alone (without street) never produces a streetAddress target", () => {
    const result = buildCanonicalTargets(pp({ houseNumber: "10" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets.address?.streetAddress).toBeUndefined();
    }
  });

  test("duplicated street/house number/addition from source data yields a schema-sized streetAddress target", () => {
    const result = buildCanonicalTargets(
      pp({ street: "Meersburger Straße 93", houseNumber: "93", addressAddition: "Meersburger Straße 93" }),
    );
    expect(result).toMatchObject({ success: true, targets: { address: { streetAddress: "Meersburger Straße 93" } } });
  });

  test("street and house number together produce a streetAddress target", () => {
    const result = buildCanonicalTargets(pp({ street: "Baker Street", houseNumber: "10" }));
    expect(result).toMatchObject({ success: true, targets: { address: { streetAddress: "Baker Street 10" } } });
  });

  test("workPermitValidUntil produces a workPermitDate target", () => {
    const result = buildCanonicalTargets(pp({ workPermitValidUntil: "2030-01-01" }));
    expect(result).toMatchObject({ success: true, targets: { workPermitDate: "2030-01-01" } });
  });

  test("phone/postal/city/country overlay independently even when street is incomplete", () => {
    const result = buildCanonicalTargets(
      pp({ street: "Baker Street", contactPhone: "030 1234567", postalCode: "10115", city: "Berlin", country: "Deutschland" }),
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets.address).toEqual({
        phone1: "030 1234567",
        zipCode: "10115",
        cityName: "Berlin",
        countryCode: "DE",
      });
      expect(result.fieldNames).toEqual(
        expect.arrayContaining(["address.phone1", "address.zipCode", "address.cityName", "address.countryCode"]),
      );
      expect(result.fieldNames).not.toContain("address.streetAddress");
    }
  });
});

describe("buildAddressRequest — MUST-FIX 2 scenarios", () => {
  test("A. existing address + partial PP values: independent fields overlay, rest preserved", () => {
    const existing = {
      zipCode: "80331",
      streetAddress: "Old Street 1",
      cityName: "Munich",
      countryCode: "DE",
      phone1: "089 000000",
      phone2: "089 111111",
      postalLicensePlate: "M",
    };
    const result = buildAddressRequest(existing, { zipCode: "10115", cityName: "Berlin" });
    expect(result).toEqual({
      zipCode: "10115",
      streetAddress: "Old Street 1",
      cityName: "Berlin",
      countryCode: "DE",
      phone1: "089 000000",
      phone2: "089 111111",
      postalLicensePlate: "M",
    });
  });

  test("B. existing address + complete PP street overlays streetAddress only", () => {
    const existing = { zipCode: "80331", streetAddress: "Old Street 1", cityName: "Munich", phone1: "089 000000" };
    const result = buildAddressRequest(existing, { streetAddress: "New Street 5" });
    expect(result).toEqual({ zipCode: "80331", streetAddress: "New Street 5", cityName: "Munich", phone1: "089 000000" });
  });

  test("C. no existing address + complete PP values builds a fresh, partial-by-necessity object", () => {
    const result = buildAddressRequest(null, {
      phone1: "030 1234567",
      zipCode: "10115",
      cityName: "Berlin",
      countryCode: "DE",
      streetAddress: "Baker Street 10",
    });
    expect(result).toEqual({
      phone1: "030 1234567",
      zipCode: "10115",
      cityName: "Berlin",
      countryCode: "DE",
      streetAddress: "Baker Street 10",
    });
  });

  test("D. no existing address + phone only is a valid minimal object", () => {
    const result = buildAddressRequest(undefined, { phone1: "030 1234567" });
    expect(result).toEqual({ phone1: "030 1234567" });
  });

  test("F. no existing address + no PP address data omits the address key entirely", () => {
    const result = buildAddressRequest(null, undefined);
    expect(result).toBeUndefined();
  });

  test("phone/postal/city/country are never suppressed merely because street is incomplete", () => {
    const existing = { streetAddress: "Old Street 1" };
    const result = buildAddressRequest(existing, { phone1: "030 1234567", zipCode: "10115" });
    expect(result).toEqual({ streetAddress: "Old Street 1", phone1: "030 1234567", zipCode: "10115" });
  });

  test("address:null is never produced by this function under any input", () => {
    const result = buildAddressRequest(null, undefined);
    expect(result).not.toBeNull();
    expect(result).toBeUndefined();
  });
});

describe("targetsAlreadyCurrent / canonicalizeCurrent — no-op comparison", () => {
  test("all intended values already equal current values -> already current", () => {
    const targets = { birthDate: "1990-01-01", iban: "DE89370400440532013000" };
    const current = canonicalizeCurrent({ birthDate: "1990-01-01", iban: "de89 3704 0044 0532 0130 00" });
    expect(targetsAlreadyCurrent(targets, current)).toBe(true);
  });

  test("one intended value differs -> not already current (PUT required)", () => {
    const targets = { birthDate: "1990-01-01", email: "new@example.invalid" };
    const current = canonicalizeCurrent({ birthDate: "1990-01-01", email: "old@example.invalid" });
    expect(targetsAlreadyCurrent(targets, current)).toBe(false);
  });

  test("a target key that is absent contributes no comparison at all", () => {
    const targets = { birthDate: "1990-01-01" };
    const current = canonicalizeCurrent({ birthDate: "1990-01-01", email: "whatever@example.invalid" });
    expect(targetsAlreadyCurrent(targets, current)).toBe(true);
  });

  test("address sub-fields compared independently", () => {
    const targets = { address: { phone1: "030 1234567" } };
    const current = canonicalizeCurrent({ address: { phone1: "030 1234567", cityName: "Berlin" } });
    expect(targetsAlreadyCurrent(targets, current)).toBe(true);
  });
});

// PowerPeople catalog countries whose ISO code is not a member of
// Zvoove's Iso2Code enum — none may ever produce a (substitute) code.
const UNREPRESENTABLE_COUNTRIES = [
  ["Åland", "AX"],
  ["Cookinseln", "CK"],
  ["Sudan", "SD"],
  ["Südsudan", "SS"],
  ["São Tomé und Príncipe", "ST"],
  ["Taiwan", "TW"],
  ["Kosovo", "XK"],
] as const;

describe("resolveZvooveCountryCode", () => {
  test("Deutschland resolves to DE", () => {
    expect(resolveZvooveCountryCode("Deutschland")).toBe("DE");
  });

  test.each(UNREPRESENTABLE_COUNTRIES)("%s (%s) resolves to null — no substitute code", (name) => {
    expect(resolveZvooveCountryCode(name)).toBeNull();
  });

  test("a name outside PP's catalog resolves to null", () => {
    expect(resolveZvooveCountryCode("Nichtland")).toBeNull();
  });
});

describe("mapGenderToZvoove", () => {
  test.each([
    ["Männlich", "Male"],
    ["Weiblich", "Female"],
    ["Divers", "Diverse"],
  ])("%s -> %s", (value, expected) => {
    expect(mapGenderToZvoove(value)).toBe(expected);
  });

  test.each([
    ["male", "Male"],
    ["female", "Female"],
    ["diverse", "Diverse"],
  ])("legacy %s normalizes to %s", (value, expected) => {
    expect(mapGenderToZvoove(value)).toBe(expected);
  });

  test.each(["Keine Angabe", "not_specified"])("%s is not mapped (preserve Zvoove) — never Indefinite", (value) => {
    expect(mapGenderToZvoove(value)).toBeUndefined();
  });

  test.each([null, undefined, "", "   ", "Unbekannt", "Indefinite", "Male", "constructor", "toString"])(
    "empty/unrecognized value %s is not mapped",
    (value) => {
      expect(mapGenderToZvoove(value)).toBeUndefined();
    },
  );
});

describe("mapMaritalStatusToZvoove", () => {
  test.each([
    ["Ledig", "NotMarried"],
    ["Verheiratet", "Married"],
    ["single", "NotMarried"],
    ["married", "Married"],
  ])("%s -> %s", (value, expected) => {
    expect(mapMaritalStatusToZvoove(value)).toBe(expected);
  });

  test.each(["Geschieden", "divorced"])("%s is not mapped yet (preserve Zvoove)", (value) => {
    expect(mapMaritalStatusToZvoove(value)).toBeUndefined();
  });

  test.each([
    null,
    undefined,
    "",
    "  ",
    "Verwitwet",
    "Eingetragene Lebenspartnerschaft",
    "Getrennt lebend",
    "Keine Angabe",
    "widowed",
    "not_specified",
    "Unknown",
    "NotMarried",
    "constructor",
  ])("unproven/unrecognized value %s is not mapped", (value) => {
    expect(mapMaritalStatusToZvoove(value)).toBeUndefined();
  });

  test("never produces Unknown for any PP or legacy value", () => {
    const inputs = ["Ledig", "Verheiratet", "Geschieden", "Verwitwet", "Keine Angabe", "single", "married", "divorced", "widowed", "not_specified"];
    for (const value of inputs) {
      expect(mapMaritalStatusToZvoove(value)).not.toBe("Unknown");
    }
  });
});

describe("buildCanonicalTargets — personal fields", () => {
  test("country of birth and nationality Deutschland become DE targets", () => {
    const result = buildCanonicalTargets(pp({ countryOfBirth: "Deutschland", nationality: "Deutschland" }));
    expect(result).toMatchObject({ success: true, targets: { birthCountryCode: "DE", citizenshipCountryCode: "DE" } });
    if (result.success) {
      expect(result.fieldNames).toEqual(expect.arrayContaining(["birthCountryCode", "citizenshipCountryCode"]));
    }
  });

  test("proven gender and marital status become targets and are reported", () => {
    const result = buildCanonicalTargets(pp({ gender: "Weiblich", maritalStatus: "Verheiratet" }));
    expect(result).toMatchObject({ success: true, targets: { gender: "Female", maritalStatus: "Married" } });
    if (result.success) {
      expect(result.fieldNames).toEqual(expect.arrayContaining(["gender", "maritalStatus"]));
    }
  });

  test("empty personal fields produce no target and are not reported", () => {
    const result = buildCanonicalTargets(pp({ countryOfBirth: "  ", nationality: "", gender: "", maritalStatus: null }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets).not.toHaveProperty("birthCountryCode");
      expect(result.targets).not.toHaveProperty("citizenshipCountryCode");
      expect(result.targets).not.toHaveProperty("gender");
      expect(result.targets).not.toHaveProperty("maritalStatus");
      // Only the fixture's default email remains a reported field.
      expect(result.fieldNames).toEqual(["email"]);
    }
  });

  test("Keine Angabe and Geschieden are neither targets nor reported as transferred", () => {
    const result = buildCanonicalTargets(pp({ gender: "Keine Angabe", maritalStatus: "Geschieden" }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets.gender).toBeUndefined();
      expect(result.targets.maritalStatus).toBeUndefined();
      expect(result.fieldNames).not.toContain("gender");
      expect(result.fieldNames).not.toContain("maritalStatus");
    }
  });

  test.each(UNREPRESENTABLE_COUNTRIES)("country of birth %s fails the export closed", (name) => {
    expect(buildCanonicalTargets(pp({ countryOfBirth: name, nationality: "Deutschland" }))).toEqual({
      success: false,
      errorCode: "invalid_country_mapping",
    });
  });

  test.each(UNREPRESENTABLE_COUNTRIES)("nationality %s fails the export closed", (name) => {
    expect(buildCanonicalTargets(pp({ countryOfBirth: "Deutschland", nationality: name }))).toEqual({
      success: false,
      errorCode: "invalid_country_mapping",
    });
  });

  test("a nationality outside PP's catalog fails closed", () => {
    expect(buildCanonicalTargets(pp({ nationality: "Nichtland" }))).toEqual({ success: false, errorCode: "invalid_country_mapping" });
  });
});

describe("canonicalizeCurrent / targetsAlreadyCurrent — personal fields", () => {
  test("null or blank current values are absent, present values are kept", () => {
    expect(
      canonicalizeCurrent({ birthCountryCode: null, citizenshipCountryCode: " ", gender: "Indefinite", maritalStatus: "Married" }),
    ).toEqual({ gender: "Indefinite", maritalStatus: "Married" });
  });

  test("equal values are already current", () => {
    const targets = { birthCountryCode: "DE", citizenshipCountryCode: "DE", gender: "Male", maritalStatus: "NotMarried" } as const;
    expect(targetsAlreadyCurrent(targets, { ...targets })).toBe(true);
  });

  test.each([
    ["birthCountryCode", { birthCountryCode: "DE" }, {}],
    ["citizenshipCountryCode", { citizenshipCountryCode: "DE" }, { citizenshipCountryCode: "AT" }],
    ["gender", { gender: "Male" }, { gender: "Indefinite" }],
    ["maritalStatus", { maritalStatus: "NotMarried" }, { maritalStatus: "Married" }],
  ] as const)("a differing or missing %s is not current", (_field, targets, current) => {
    expect(targetsAlreadyCurrent(targets, current)).toBe(false);
  });

  test("an absent personal target never forces an update, whatever Zvoove holds", () => {
    expect(targetsAlreadyCurrent({}, { gender: "Indefinite", maritalStatus: "Married", citizenshipCountryCode: "AT" })).toBe(true);
  });
});

describe("candidateCurrentValues / employeeCurrentValues", () => {
  test("candidate read-back includes the four personal fields", () => {
    const candidate = {
      birthDate: "2000-08-05",
      birthCountryCode: "DE",
      citizenshipCountryCode: "DE",
      gender: "Male",
      maritalStatus: "NotMarried",
      address: null,
    } as unknown as ZvooveCandidateFull;
    expect(candidateCurrentValues(candidate)).toEqual({
      birthDate: "2000-08-05",
      birthCountryCode: "DE",
      citizenshipCountryCode: "DE",
      gender: "Male",
      maritalStatus: "NotMarried",
    });
  });

  test("employee read-back includes the four personal fields", () => {
    const employee = {
      birthCountryCode: "DE",
      citizenshipCountryCode: "AT",
      gender: "Female",
      maritalStatus: "Married",
      address: null,
    } as unknown as ZvooveEmployeeFull;
    expect(employeeCurrentValues(employee)).toEqual({
      birthCountryCode: "DE",
      citizenshipCountryCode: "AT",
      gender: "Female",
      maritalStatus: "Married",
    });
  });
});

describe("production-shaped regression (candidate 100007164)", () => {
  // PowerPeople profile and the live Zvoove candidate as observed before
  // this fix: birthDate already correct; birth country/citizenship/marital
  // status unset; gender left at Zvoove's Indefinite.
  const ppProfile = pp({
    email: "",
    dateOfBirth: "2000-08-05",
    countryOfBirth: "Deutschland",
    nationality: "Deutschland",
    gender: "Männlich",
    maritalStatus: "Ledig",
  });
  const zvooveBefore = canonicalizeCurrent({
    birthDate: "2000-08-05",
    birthCountryCode: null,
    citizenshipCountryCode: null,
    gender: "Indefinite",
    maritalStatus: null,
  });

  test("targets overlay DE/DE/Male/NotMarried and keep the unchanged birthDate", () => {
    const result = buildCanonicalTargets(ppProfile);
    expect(result).toEqual({
      success: true,
      targets: {
        birthDate: "2000-08-05",
        birthCountryCode: "DE",
        citizenshipCountryCode: "DE",
        gender: "Male",
        maritalStatus: "NotMarried",
      },
      fieldNames: ["birthDate", "birthCountryCode", "citizenshipCountryCode", "gender", "maritalStatus"],
    });
  });

  test("birthDate alone is already current; the personal fields are not", () => {
    const result = buildCanonicalTargets(ppProfile);
    if (!result.success) throw new Error("expected success");
    expect(targetsAlreadyCurrent({ birthDate: result.targets.birthDate }, zvooveBefore)).toBe(true);
    expect(targetsAlreadyCurrent(result.targets, zvooveBefore)).toBe(false);
  });
});

describe("mapSalutationToZvoove (Anrede, Ticket #79)", () => {
  test.each([
    ["Herr", "Mr"],
    ["Frau", "Mrs"],
  ])("%s -> %s", (value, expected) => {
    expect(mapSalutationToZvoove(value)).toBe(expected);
  });

  test.each([null, undefined, "", "   ", "Divers", "herr", "Mr", "Mrs", "constructor", "toString"])(
    "empty/unrecognized value %s is not mapped (preserve Zvoove)",
    (value) => {
      expect(mapSalutationToZvoove(value)).toBeUndefined();
    },
  );
});

describe("buildCanonicalTargets — salutation", () => {
  test("Herr/Frau become a salutation target and are reported as attempted", () => {
    const herr = buildCanonicalTargets(pp({ salutation: "Herr" }));
    expect(herr).toMatchObject({ success: true, targets: { salutation: "Mr" } });
    if (herr.success) expect(herr.fieldNames).toContain("salutation");
    const frau = buildCanonicalTargets(pp({ salutation: "Frau" }));
    expect(frau).toMatchObject({ success: true, targets: { salutation: "Mrs" } });
  });

  test("a historical NULL Anrede yields no salutation target and no attempted field", () => {
    const result = buildCanonicalTargets(pp({ salutation: null }));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.targets).not.toHaveProperty("salutation");
      expect(result.fieldNames).not.toContain("salutation");
    }
  });

  test("salutation and gender are independent", () => {
    const result = buildCanonicalTargets(pp({ salutation: "Herr", gender: "Weiblich" }));
    expect(result).toMatchObject({ success: true, targets: { salutation: "Mr", gender: "Female" } });
  });
});

describe("canonicalizeCurrent — salutation", () => {
  test("carries the existing Zvoove salutation for the no-op comparison and read-back", () => {
    expect(canonicalizeCurrent({ salutation: "Mrs" })).toEqual({ salutation: "Mrs" });
    expect(canonicalizeCurrent({ salutation: " " })).toEqual({});
  });
});

describe("targetsAlreadyCurrent — salutation", () => {
  test("a differing salutation is not current (so the write happens even if nothing else changed)", () => {
    expect(targetsAlreadyCurrent({ salutation: "Mr" }, canonicalizeCurrent({ salutation: "Mrs" }))).toBe(false);
    expect(targetsAlreadyCurrent({ salutation: "Mr" }, canonicalizeCurrent({ salutation: null }))).toBe(false);
  });

  test("an identical salutation is current, and no target is always current", () => {
    expect(targetsAlreadyCurrent({ salutation: "Mrs" }, canonicalizeCurrent({ salutation: "Mrs" }))).toBe(true);
    expect(targetsAlreadyCurrent({}, canonicalizeCurrent({ salutation: "Mrs" }))).toBe(true);
  });
});
