import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildCanonicalTargets, type PpExportFields } from "@/lib/zvoove/outbound/canonicalize";
import { updateCandidateV5RequestSchema } from "@/lib/zvoove/outbound/schemas/candidate-update-request";
import { updateEmployeeV3RequestSchema } from "@/lib/zvoove/outbound/schemas/employee-update-request";

// BANK-02 adds a bank name / BIC identification for PowerPeople staff. The
// Zvoove export is deliberately NOT changed: it still sends the IBAN only and
// keeps its existing bankKey behavior. Nothing is added to a Zvoove request
// without verified API documentation and a separate approval.

const PP: PpExportFields = {
  dateOfBirth: "1990-01-01",
  placeOfBirth: "Berlin",
  email: "erika@example.invalid",
  contactPhone: null,
  street: null,
  houseNumber: null,
  addressAddition: null,
  postalCode: null,
  city: null,
  country: null,
  iban: "DE89 3704 0044 0532 0130 00",
  workPermitValidUntil: null,
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Frau",
  gender: "Weiblich",
  maritalStatus: "Ledig",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("Zvoove export is unaffected by the bank identification", () => {
  test("the canonical export targets are exactly the pre-BANK-02 set, whatever else the profile row carries", () => {
    const withIdentification = { ...PP, bankName: "Commerzbank", bic: "COBADEFFXXX", bankCode: "37040044", bankLookupStatus: "identified" };
    const built = buildCanonicalTargets(withIdentification as PpExportFields);

    expect(built.success).toBe(true);
    if (!built.success) return;
    expect(built.targets.iban).toBe("DE89370400440532013000");
    expect(JSON.stringify(built.targets)).not.toMatch(/Commerzbank|COBADEFFXXX|bankName|"bic"|bankCode|identified/);
    expect(built).toEqual(buildCanonicalTargets(PP));
  });

  test("the Zvoove request schemas still carry the IBAN and gained nothing bank-related", () => {
    const keys = (schema: { shape: Record<string, unknown> }) => Object.keys(schema.shape);
    expect(keys(updateCandidateV5RequestSchema)).toEqual(expect.arrayContaining(["iban", "bankKey"]));
    expect(keys(updateEmployeeV3RequestSchema)).toContain("iban");
    for (const schema of [updateCandidateV5RequestSchema, updateEmployeeV3RequestSchema]) {
      expect(keys(schema).filter((key) => /bic|bankname|bank_name|bankcode|lookup|identif/i.test(key))).toEqual([]);
    }
  });

  test("nothing under lib/zvoove reads or sends the identification columns", () => {
    for (const file of sourceFiles("lib/zvoove")) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/bank_code|bank_name|bank_lookup|bank_directory|bank_identified|lib\/bank\//);
    }
  });

  test("the export's profile read still selects exactly the pre-BANK-02 columns", () => {
    const text = readFileSync("lib/zvoove/outbound/pp-fields.ts", "utf8");
    expect(text).toContain(
      '"date_of_birth, place_of_birth, contact_phone, street, house_number, address_addition, postal_code, city, country, iban, work_permit_valid_until, country_of_birth, nationality, salutation, gender, marital_status"',
    );
    expect(text).not.toMatch(/\bbic\b|bank_/);
  });

  test("the bankKey is still only passed through from Zvoove's own value, never derived from the bank directory", () => {
    const mapping = readFileSync("lib/zvoove/outbound/candidate-mapping.ts", "utf8");
    expect(mapping).toContain('assignIfPresent(request, "bankKey", fresh.bankKey);');
    expect(mapping).not.toMatch(/blz|bankleitzahl|bank-directory|bankCode/i);
  });
});
