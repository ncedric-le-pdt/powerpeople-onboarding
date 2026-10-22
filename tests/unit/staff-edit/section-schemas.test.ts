import { describe, expect, test } from "vitest";
import {
  STAFF_SECTION_FIELDS,
  type StaffSection,
} from "@/lib/staff-edit/field-registry";
import {
  toDbValues,
  toFormValues,
  validateStaffSection,
  type StaffFormValues,
} from "@/lib/staff-edit/section-schemas";

const CONTEXT = { today: "2026-10-08", year: 2026 };

const PERSONAL: StaffFormValues = {
  salutation: "Herr",
  firstName: "Anaïs",
  lastName: "Testperson",
  dateOfBirth: "1990-05-15",
  placeOfBirth: "Berlin",
  countryOfBirth: "Deutschland",
  gender: "Männlich",
  maritalStatus: "Ledig",
};

const ADDRESS: StaffFormValues = {
  street: "Musterstraße",
  houseNumber: "12a",
  addressAddition: "",
  postalCode: "10115",
  city: "Berlin",
  country: "Deutschland",
  contactPhone: "+49 151 23456789",
};

const EMPLOYMENT: StaffFormValues = {
  currentStatus: "employed",
  otherCurrentStatus: "",
  desiredStartDate: "",
  hasSecondaryEmployment: "no",
  secondaryEmploymentType: "",
  secondaryEmploymentOther: "",
  secondaryEmployerName: "",
  apprenticeshipCompanyName: "",
  currentEmployerName: "Beispiel GmbH",
  currentEmploymentType: "full_time",
  hadTempAgencyEmployment18m: "no",
  priorAgencyEmployerName: "",
  priorAgencyFrom: "",
  priorAgencyTo: "",
  priorAgencyClientName: "",
  hadShortTermEmploymentThisYear: "no",
  shortTermEmploymentDays: "",
};

const BANK: StaffFormValues = { accountHolder: "Max Mustermann", iban: "DE89 3704 0044 0532 0130 00" };
const TAX: StaffFormValues = { taxId: "86095742719", taxIdProvidedToOtherEmployer: "no" };
const INSURANCE: StaffFormValues = {
  socialSecurityNumber: "",
  insuranceType: "gesetzlich",
  insuranceStatus: "self",
  providerName: "AOK",
};
const RESIDENCE: StaffFormValues = { residencePermitValidUntil: "2030-01-01", workPermitValidUntil: "" };

const BASE: Record<StaffSection, StaffFormValues> = {
  personal: PERSONAL,
  address: ADDRESS,
  employment: EMPLOYMENT,
  bank: BANK,
  tax: TAX,
  insurance: INSURANCE,
  residence: RESIDENCE,
};

function validate(section: StaffSection, overrides: StaffFormValues = {}, stored: StaffFormValues = BASE[section]) {
  return validateStaffSection(section, { ...BASE[section], ...overrides }, stored, CONTEXT);
}

function errorsOf(result: ReturnType<typeof validate>): Record<string, string> {
  if (result.ok) throw new Error("expected validation errors");
  return result.fieldErrors;
}

describe("validateStaffSection — the canonical applicant validation, reused", () => {
  test.each(Object.keys(BASE) as StaffSection[])("the unchanged %s section is valid", (section) => {
    expect(validate(section).ok).toBe(true);
  });

  test("personal data rules come from the applicant schema", () => {
    expect(errorsOf(validate("personal", { firstName: "Max1" }))).toHaveProperty("firstName");
    expect(errorsOf(validate("personal", { dateOfBirth: "2999-01-01" }))).toHaveProperty("dateOfBirth");
    expect(errorsOf(validate("personal", { dateOfBirth: "2020-01-01" }))).toHaveProperty("dateOfBirth");
    expect(errorsOf(validate("personal", { placeOfBirth: "" }))).toHaveProperty("placeOfBirth");
    expect(errorsOf(validate("personal", { countryOfBirth: "Atlantis" }))).toHaveProperty("countryOfBirth");
    expect(errorsOf(validate("personal", { salutation: "Dr." }))).toHaveProperty("salutation");
    expect(errorsOf(validate("personal", { gender: "Alien" }))).toHaveProperty("gender");
  });

  test("nationality and branch are not part of the personal schema (extra keys are refused)", () => {
    expect(errorsOf(validate("personal", { nationality: "Kamerun" }))).toHaveProperty("_form");
    expect(errorsOf(validate("personal", { branch: "Hannover" }))).toHaveProperty("_form");
    expect(errorsOf(validate("address", { email: "x@example.invalid" }))).toHaveProperty("_form");
  });

  test("a non-string value is refused", () => {
    const result = validateStaffSection(
      "address",
      { ...ADDRESS, street: 5 as unknown as string },
      ADDRESS,
      CONTEXT,
    );
    expect(result.ok).toBe(false);
  });

  test("address: phone, German postal code (format and existence), country", () => {
    expect(errorsOf(validate("address", { contactPhone: "abc" }))).toHaveProperty("contactPhone");
    expect(errorsOf(validate("address", { postalCode: "1011" }))).toHaveProperty("postalCode");
    expect(errorsOf(validate("address", { postalCode: "00000" }))).toHaveProperty("postalCode");
    expect(errorsOf(validate("address", { country: "Atlantis" }))).toHaveProperty("country");
    expect(validate("address", { country: "Österreich", postalCode: "1010" }).ok).toBe(true);
  });

  test("bank, Steuer-ID and SSN formats and checksums", () => {
    expect(errorsOf(validate("bank", { iban: "DE89370400440532013001" }))).toHaveProperty("iban");
    expect(errorsOf(validate("bank", { accountHolder: "" }))).toHaveProperty("accountHolder");
    expect(errorsOf(validate("tax", { taxId: "12345678901" }))).toHaveProperty("taxId");
    expect(validate("tax", { taxId: "" }).ok).toBe(true);
    // Ja and Nein are both valid answers; anything else is refused.
    expect(validate("tax", { taxIdProvidedToOtherEmployer: "yes" }).ok).toBe(true);
    expect(validate("tax", { taxIdProvidedToOtherEmployer: "no" }).ok).toBe(true);
    expect(errorsOf(validate("tax", { taxIdProvidedToOtherEmployer: "maybe" }))).toHaveProperty("taxIdProvidedToOtherEmployer");
    expect(errorsOf(validate("insurance", { socialSecurityNumber: "15070649C104" }))).toHaveProperty("socialSecurityNumber");
    expect(validate("insurance", { socialSecurityNumber: "15070649C103" }).ok).toBe(true);
  });

  test("employment conditional rules", () => {
    expect(errorsOf(validate("employment", { currentStatus: "other", otherCurrentStatus: "" }))).toHaveProperty("otherCurrentStatus");
    expect(errorsOf(validate("employment", { currentEmployerName: "" }))).toHaveProperty("currentEmployerName");
    expect(errorsOf(validate("employment", { currentStatus: "apprentice", apprenticeshipCompanyName: "" }))).toHaveProperty("apprenticeshipCompanyName");
    expect(
      errorsOf(validate("employment", { hasSecondaryEmployment: "yes", secondaryEmploymentType: "mini_job", secondaryEmployerName: "" })),
    ).toHaveProperty("secondaryEmployerName");
    expect(
      errorsOf(validate("employment", { hadShortTermEmploymentThisYear: "yes", shortTermEmploymentDays: "400" })),
    ).toHaveProperty("shortTermEmploymentDays");
    expect(
      errorsOf(
        validate("employment", {
          hadTempAgencyEmployment18m: "yes",
          priorAgencyEmployerName: "A",
          priorAgencyClientName: "B",
          priorAgencyFrom: "2020-01-01",
          priorAgencyTo: "2020-06-01",
        }),
      ),
    ).toHaveProperty("priorAgencyTo");
  });
});

describe("validateStaffSection — unchanged historical values do not block a correction", () => {
  test("a past start date that is not touched is tolerated, a newly entered past date is not", () => {
    const stored = { ...EMPLOYMENT, desiredStartDate: "2020-01-01" };
    expect(validate("employment", { desiredStartDate: "2020-01-01", currentEmployerName: "Neu GmbH" }, stored).ok).toBe(true);
    expect(errorsOf(validate("employment", { desiredStartDate: "2021-01-01" }, stored))).toHaveProperty("desiredStartDate");
  });

  test("a retired option value (marital status, gender) that is not touched is tolerated", () => {
    const stored = { ...PERSONAL, maritalStatus: "Geschieden", gender: "female" };
    expect(validate("personal", { maritalStatus: "Geschieden", gender: "female", lastName: "Neu" }, stored).ok).toBe(true);
    expect(errorsOf(validate("personal", { maritalStatus: "Witwe", gender: "female" }, stored))).toHaveProperty("maritalStatus");
  });

  test("a prior-agency period that drifted out of the 18-month window is tolerated while untouched", () => {
    const stored = {
      ...EMPLOYMENT,
      hadTempAgencyEmployment18m: "yes",
      priorAgencyEmployerName: "Alt",
      priorAgencyClientName: "Kunde",
      priorAgencyFrom: "2019-01-01",
      priorAgencyTo: "2019-06-01",
    };
    expect(validate("employment", { ...stored, currentEmployerName: "Neu GmbH" }, stored).ok).toBe(true);
    expect(errorsOf(validate("employment", { ...stored, priorAgencyTo: "2019-07-01" }, stored))).toHaveProperty("priorAgencyTo");
  });

  test("unanswered historical yes/no questions stay unanswered, but cannot be cleared once answered", () => {
    const stored = { ...EMPLOYMENT, hasSecondaryEmployment: "", hadTempAgencyEmployment18m: "", hadShortTermEmploymentThisYear: "" };
    expect(validate("employment", { ...stored, currentEmployerName: "Neu GmbH" }, stored).ok).toBe(true);
    expect(errorsOf(validate("employment", { hadTempAgencyEmployment18m: "" }, EMPLOYMENT))).toHaveProperty("hadTempAgencyEmployment18m");
  });

  test("an empty required field is not tolerated just because it was empty before, unless it predates the question and its controlling answer is unchanged", () => {
    // an always-required field
    expect(errorsOf(validate("personal", { placeOfBirth: "" }, { ...PERSONAL, placeOfBirth: "" }))).toHaveProperty("placeOfBirth");
    // a detail that predates the question: tolerated while the status stays, judged once the status changes
    const preT2 = { ...EMPLOYMENT, currentEmployerName: "" };
    expect(validate("employment", { currentEmployerName: "" }, preT2).ok).toBe(true);
    expect(
      errorsOf(validate("employment", { currentStatus: "employed", currentEmployerName: "" }, { ...preT2, currentStatus: "job_seeking" })),
    ).toHaveProperty("currentEmployerName");
  });
});

describe("validateStaffSection — the tolerance cannot be used to introduce a new invalid value", () => {
  const LEGACY = { ...PERSONAL, gender: "female", maritalStatus: "Geschieden" };

  test("B: one retired value -> another retired value is rejected", () => {
    expect(errorsOf(validate("personal", { gender: "male" }, LEGACY))).toHaveProperty("gender");
    expect(errorsOf(validate("personal", { maritalStatus: "Verwitwet" }, LEGACY))).toHaveProperty("maritalStatus");
  });

  test("C: empty -> retired/invalid is rejected", () => {
    const stored = { ...PERSONAL, gender: "", maritalStatus: "" };
    expect(errorsOf(validate("personal", { gender: "female" }, stored))).toHaveProperty("gender");
    expect(errorsOf(validate("personal", { maritalStatus: "Geschieden" }, stored))).toHaveProperty("maritalStatus");
    expect(errorsOf(validate("personal", { countryOfBirth: "Atlantis" }, { ...PERSONAL, countryOfBirth: "" }))).toHaveProperty("countryOfBirth");
  });

  test("D: a valid current value -> a retired value is rejected", () => {
    expect(errorsOf(validate("personal", { gender: "female" }))).toHaveProperty("gender");
  });

  test("E: omitted or extra keys are refused outright", () => {
    const { gender, ...withoutGender } = PERSONAL;
    void gender;
    expect(validateStaffSection("personal", withoutGender, LEGACY, CONTEXT).ok).toBe(false);
    expect(errorsOf(validate("personal", { nationality: "Kamerun" }, LEGACY))).toHaveProperty("_form");
  });

  test("F/G: whitespace-only differences are the same value; any other difference is judged", () => {
    expect(validate("personal", { gender: "  female ", maritalStatus: " Geschieden", lastName: "Neu" }, LEGACY).ok).toBe(true);
    expect(errorsOf(validate("personal", { gender: "FEMALE" }, LEGACY))).toHaveProperty("gender");
    expect(errorsOf(validate("personal", { gender: "female x" }, LEGACY))).toHaveProperty("gender");
  });

  test("H: a tolerated unchanged value never hides a new invalid one in the same save", () => {
    const errors = errorsOf(validate("personal", { firstName: "Böse123", lastName: "Gut" }, LEGACY));
    expect(Object.keys(errors)).toEqual(["firstName"]);
  });

  test("I: legacy-incomplete conditional details are tolerated only while their controlling answer is unchanged", () => {
    const preT2 = { ...EMPLOYMENT, currentEmployerName: "", currentEmploymentType: "", hasSecondaryEmployment: "yes", secondaryEmploymentType: "", secondaryEmployerName: "" };
    const check = (submitted: StaffFormValues, stored: StaffFormValues) =>
      validateStaffSection("employment", submitted, stored, CONTEXT);
    // untouched: an unrelated correction is possible
    expect(check({ ...preT2, desiredStartDate: "2030-01-01" }, preT2).ok).toBe(true);
    // changing the controlling answer re-judges the detail
    const jobSeeking = { ...preT2, currentStatus: "job_seeking" };
    const toEmployed = check({ ...jobSeeking, currentStatus: "employed" }, jobSeeking);
    expect(toEmployed.ok === false && "currentEmployerName" in toEmployed.fieldErrors).toBe(true);
    const toStudent = check({ ...jobSeeking, currentStatus: "working_student" }, jobSeeking);
    expect(toStudent.ok === false && "currentEmployerName" in toStudent.fieldErrors).toBe(true);
    const noSecondary = { ...preT2, hasSecondaryEmployment: "no", secondaryEmploymentType: "" };
    const toYes = check({ ...noSecondary, hasSecondaryEmployment: "yes" }, noSecondary);
    expect(toYes.ok === false && "secondaryEmploymentType" in toYes.fieldErrors).toBe(true);
    // a typed value that is invalid on its own is never excused
    const tooLong = check({ ...preT2, currentEmployerName: "x".repeat(101) }, preT2);
    expect(tooLong.ok === false && "currentEmployerName" in tooLong.fieldErrors).toBe(true);
  });

  test("I: a prior-agency start date cannot excuse a newly chosen end date before it", () => {
    const stored = {
      ...EMPLOYMENT,
      hadTempAgencyEmployment18m: "yes",
      priorAgencyEmployerName: "Alt",
      priorAgencyClientName: "Kunde",
      priorAgencyFrom: "2019-01-01",
      priorAgencyTo: "2019-06-01",
    };
    const check = (changes: StaffFormValues) => validateStaffSection("employment", { ...stored, ...changes }, stored, CONTEXT);
    expect(check({ priorAgencyFrom: "2018-01-01" }).ok).toBe(true); // start changed, drifted end untouched
    expect(check({ priorAgencyTo: "2018-12-01" }).ok).toBe(false); // end before the unchanged start
  });

  test("J: permit dates take no tolerance at all", () => {
    expect(errorsOf(validate("residence", { residencePermitValidUntil: "2031-02-30" }))).toHaveProperty("residencePermitValidUntil");
    expect(errorsOf(validate("residence", { workPermitValidUntil: "morgen" }))).toHaveProperty("workPermitValidUntil");
  });

  test("K: the short-term year is not a field of the section", () => {
    const result = validateStaffSection("employment", { ...EMPLOYMENT, shortTermEmploymentYear: "1999" }, EMPLOYMENT, CONTEXT);
    expect(result.ok).toBe(false);
  });
});

describe("conversion between form strings and database values", () => {
  test("form -> database: trimmed text, empty -> null, yes/no -> boolean, days -> number, dates as ISO text", () => {
    const fields = STAFF_SECTION_FIELDS.employment;
    const result = toDbValues(fields, {
      ...EMPLOYMENT,
      currentEmployerName: "  Beispiel GmbH ",
      hasSecondaryEmployment: "yes",
      hadShortTermEmploymentThisYear: "yes",
      shortTermEmploymentDays: "30",
      desiredStartDate: "2027-02-01",
      otherCurrentStatus: "",
    });
    expect(result.current_employer_name).toBe("Beispiel GmbH");
    expect(result.has_secondary_employment).toBe(true);
    expect(result.had_temp_agency_employment_18m).toBe(false);
    expect(result.short_term_employment_days).toBe(30);
    expect(result.desired_start_date).toBe("2027-02-01");
    expect(result.other_current_status).toBeNull();
  });

  test("database -> form: nulls become empty strings, booleans yes/no, numbers strings", () => {
    const form = toFormValues(STAFF_SECTION_FIELDS.employment, {
      current_status: "employed",
      other_current_status: null,
      has_secondary_employment: null,
      had_temp_agency_employment_18m: false,
      had_short_term_employment_this_year: true,
      short_term_employment_days: 12,
      desired_start_date: "2027-01-01",
    });
    expect(form.otherCurrentStatus).toBe("");
    expect(form.hasSecondaryEmployment).toBe("");
    expect(form.hadTempAgencyEmployment18m).toBe("no");
    expect(form.hadShortTermEmploymentThisYear).toBe("yes");
    expect(form.shortTermEmploymentDays).toBe("12");
    expect(form.currentStatus).toBe("employed");
    expect(form.priorAgencyFrom).toBe("");
  });
});

describe("validateStaffSection — bank section is never tolerated when invalid (BANK-01)", () => {
  const LEGACY_BANK: StaffFormValues = { accountHolder: "", iban: "DE89370400440532013001" };

  test("an unchanged blank holder or invalid IBAN is refused, not excused as historical", () => {
    const result = validateStaffSection("bank", LEGACY_BANK, LEGACY_BANK, CONTEXT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.fieldErrors).sort()).toEqual(["accountHolder", "iban"]);
  });

  test("fixing one value while the other stays invalid is still refused", () => {
    const result = validateStaffSection("bank", { ...LEGACY_BANK, accountHolder: "Erika Beispiel" }, LEGACY_BANK, CONTEXT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.fieldErrors)).toEqual(["iban"]);
  });

  test("a whitespace-only holder is refused", () => {
    expect(errorsOf(validate("bank", { accountHolder: "   " }))).toHaveProperty("accountHolder");
  });

  test("an unrelated section is not affected by legacy-invalid bank values", () => {
    expect(validate("tax", {}, BASE.tax).ok).toBe(true);
  });
});

describe("validateStaffSection — Steuer-ID follow-up answer", () => {
  const HISTORICAL_TAX: StaffFormValues = { taxId: "86095742719", taxIdProvidedToOtherEmployer: "" };

  test("a historical unanswered (NULL) question is tolerated while it stays unchanged", () => {
    expect(validateStaffSection("tax", HISTORICAL_TAX, HISTORICAL_TAX, CONTEXT).ok).toBe(true);
    // Correcting only the Steuer-ID does not force an answer.
    expect(
      validateStaffSection("tax", { ...HISTORICAL_TAX, taxId: "47036892816" }, HISTORICAL_TAX, CONTEXT).ok,
    ).toBe(true);
  });

  test("staff can set Ja or Nein on a historical NULL", () => {
    for (const answer of ["yes", "no"]) {
      const result = validateStaffSection("tax", { ...HISTORICAL_TAX, taxIdProvidedToOtherEmployer: answer }, HISTORICAL_TAX, CONTEXT);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.values.tax_id_provided_to_other_employer).toBe(answer === "yes");
    }
  });

  test("an answered question cannot be blanked out again", () => {
    const stored = { taxId: "86095742719", taxIdProvidedToOtherEmployer: "no" };
    const result = validateStaffSection("tax", { ...stored, taxIdProvidedToOtherEmployer: "" }, stored, CONTEXT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fieldErrors).toHaveProperty("taxIdProvidedToOtherEmployer");
  });

  test("an unanswered question maps to NULL in the database values, never to false", () => {
    const result = validateStaffSection("tax", HISTORICAL_TAX, HISTORICAL_TAX, CONTEXT);
    expect(result.ok && result.values.tax_id_provided_to_other_employer).toBeNull();
  });
});
