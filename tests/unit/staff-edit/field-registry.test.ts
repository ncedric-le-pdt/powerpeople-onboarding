import { describe, expect, test } from "vitest";
import {
  STAFF_FIELD_KEYS,
  STAFF_SECTIONS,
  STAFF_SECTION_FIELDS,
  STAFF_SECTION_KEYS,
  STAFF_SECTION_LABELS,
  isStaffSection,
  staffFieldLabel,
  touchesZvooveField,
} from "@/lib/staff-edit/field-registry";
import { EXPORT_FIELD_NAMES } from "@/lib/zvoove/outbound/errors";

describe("staff field registry", () => {
  test("every section has fields, a German label and unique keys", () => {
    for (const section of STAFF_SECTIONS) {
      expect(STAFF_SECTION_FIELDS[section].length).toBeGreaterThan(0);
      expect(STAFF_SECTION_LABELS[section]).toBeTruthy();
      expect(new Set(STAFF_SECTION_KEYS[section]).size).toBe(STAFF_SECTION_KEYS[section].length);
    }
    expect(new Set(STAFF_FIELD_KEYS).size).toBe(STAFF_FIELD_KEYS.length);
  });

  test("every field has a human-readable German label (never the column name)", () => {
    for (const key of STAFF_FIELD_KEYS) {
      const label = staffFieldLabel(key);
      expect(label, key).not.toBe(key);
      expect(label).not.toMatch(/_/);
    }
  });

  test("an unknown key falls back to itself (never throws)", () => {
    expect(staffFieldLabel("not_a_field")).toBe("not_a_field");
  });

  test("isStaffSection only accepts the known sections", () => {
    expect(isStaffSection("address")).toBe(true);
    expect(isStaffSection("applicants")).toBe(false);
    expect(isStaffSection(undefined)).toBe(false);
  });

  test("nothing excluded from Bearbeiten is part of any section", () => {
    for (const excluded of [
      "nationality", "is_eu_citizen", "branch", "email", "phone", "status", "current_step",
      "short_term_employment_year", "preferred_employment_type", "weekly_hours", "employment_priority",
      "information_correct", "privacy_notice_acknowledged", "document_authenticity_confirmed",
    ]) {
      expect(STAFF_FIELD_KEYS).not.toContain(excluded);
    }
  });

  // Mapping of the Zvoove export's own field names to the PowerPeople
  // columns that feed them. A new export field breaks this test until the
  // registry (and therefore the Lohn alignment reminder) is reviewed.
  const EXPORT_FIELD_TO_COLUMNS: Record<string, string[]> = {
    birthDate: ["date_of_birth"],
    birthPlace: ["place_of_birth"],
    email: [], // applicants.email: the dedicated email correction owns it
    iban: ["iban"],
    workPermitDate: ["work_permit_valid_until"],
    birthCountryCode: ["country_of_birth"],
    citizenshipCountryCode: [], // nationality: read-only in Bearbeiten
    salutation: ["salutation"],
    gender: ["gender"],
    maritalStatus: ["marital_status"],
    "address.phone1": ["contact_phone"],
    "address.zipCode": ["postal_code"],
    "address.cityName": ["city"],
    "address.countryCode": ["country"],
    "address.streetAddress": ["street", "house_number", "address_addition"],
  };

  test("the Zvoove-relevant fields are exactly the columns the export maps", () => {
    for (const exportField of EXPORT_FIELD_NAMES) {
      expect(EXPORT_FIELD_TO_COLUMNS, `unmapped export field ${exportField}`).toHaveProperty(exportField);
    }
    const expected = new Set(Object.values(EXPORT_FIELD_TO_COLUMNS).flat());
    const actual = new Set(
      STAFF_SECTIONS.flatMap((s) => STAFF_SECTION_FIELDS[s]).filter((f) => f.zvoove).map((f) => f.key),
    );
    expect(actual).toEqual(expected);
  });

  test("touchesZvooveField", () => {
    expect(touchesZvooveField(["street"])).toBe(true);
    expect(touchesZvooveField(["first_name", "iban"])).toBe(true);
    expect(touchesZvooveField(["first_name", "last_name"])).toBe(false);
    expect(touchesZvooveField(["tax_id", "social_security_number", "current_employer_name"])).toBe(false);
    // The Steuer-ID follow-up answer has no Zvoove destination (and must not get one by accident).
    expect(touchesZvooveField(["tax_id_provided_to_other_employer"])).toBe(false);
    expect(touchesZvooveField([])).toBe(false);
  });
});
