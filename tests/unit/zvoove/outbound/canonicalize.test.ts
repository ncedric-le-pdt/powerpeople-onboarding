import { describe, test, expect } from "vitest";
import {
  buildCanonicalTargets,
  buildAddressRequest,
  buildStreetAddress,
  canonicalizeCurrent,
  targetsAlreadyCurrent,
  type PpExportFields,
} from "@/lib/zvoove/outbound/canonicalize";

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
