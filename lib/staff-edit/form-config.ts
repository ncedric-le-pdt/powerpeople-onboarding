import {
  CURRENT_EMPLOYMENT_TYPE_OPTIONS,
  CURRENT_STATUS_OPTIONS,
  EMPLOYER_STATUSES,
  HAS_SECONDARY_EMPLOYMENT_OPTIONS,
  SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
  YES_NO_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { INSURANCE_STATUS_OPTIONS, INSURANCE_TYPE_OPTIONS } from "@/lib/onboarding/additional-info-options";
import {
  GENDER_OPTIONS,
  MARITAL_STATUS_OPTIONS,
  SALUTATION_OPTIONS,
} from "@/lib/onboarding/personal-data-options";
import type { StaffSection } from "@/lib/staff-edit/field-registry";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";

// Declarative description of each section's edit form. The field names are
// the canonical form-schema names (see section-schemas.ts); option lists are
// the applicant flow's own lists, so staff pick from exactly the same values.

export type StaffFormOption = { value: string; label: string };

type FieldBase = {
  name: string;
  label: string;
  required?: boolean;
  /** Conditional fields appear only while their parent answer applies (same rules as the applicant flow). */
  visible?: (values: StaffFormValues) => boolean;
};

export type StaffFormField =
  | (FieldBase & { type: "text" | "tel"; maxLength?: number; autoComplete?: string })
  | (FieldBase & { type: "date" })
  | (FieldBase & { type: "number" })
  | (FieldBase & { type: "select"; options: readonly StaffFormOption[] })
  | (FieldBase & { type: "country" });

const status = (v: StaffFormValues) => v.currentStatus;
const secondaryTyped = (v: StaffFormValues) => v.hasSecondaryEmployment === "yes" && v.secondaryEmploymentType !== "";

export const STAFF_FORM_FIELDS: Record<StaffSection, readonly StaffFormField[]> = {
  personal: [
    { name: "salutation", label: "Anrede", type: "select", options: SALUTATION_OPTIONS, required: true },
    { name: "firstName", label: "Vorname", type: "text", maxLength: 100, required: true, autoComplete: "off" },
    { name: "lastName", label: "Nachname", type: "text", maxLength: 100, required: true, autoComplete: "off" },
    { name: "dateOfBirth", label: "Geburtsdatum", type: "date", required: true },
    { name: "placeOfBirth", label: "Geburtsort", type: "text", maxLength: 100, required: true },
    { name: "countryOfBirth", label: "Geburtsland", type: "country", required: true },
    { name: "gender", label: "Geschlecht", type: "select", options: GENDER_OPTIONS, required: true },
    { name: "maritalStatus", label: "Familienstand", type: "select", options: MARITAL_STATUS_OPTIONS, required: true },
  ],
  address: [
    { name: "street", label: "Straße", type: "text", maxLength: 100, required: true },
    { name: "houseNumber", label: "Hausnummer", type: "text", maxLength: 20, required: true },
    { name: "addressAddition", label: "Adresszusatz", type: "text", maxLength: 100 },
    { name: "postalCode", label: "Postleitzahl", type: "text", maxLength: 12, required: true },
    { name: "city", label: "Stadt", type: "text", maxLength: 100, required: true },
    { name: "country", label: "Land", type: "country", required: true },
    { name: "contactPhone", label: "Telefonnummer", type: "tel", maxLength: 30, required: true },
  ],
  employment: [
    { name: "currentStatus", label: "Aktueller Status", type: "select", options: CURRENT_STATUS_OPTIONS, required: true },
    {
      name: "otherCurrentStatus", label: "Sonstiger Status", type: "text", maxLength: 100, required: true,
      visible: (v) => status(v) === "other",
    },
    {
      name: "currentEmployerName", label: "Arbeitgeber", type: "text", maxLength: 100, required: true,
      visible: (v) => EMPLOYER_STATUSES.has(status(v)),
    },
    {
      name: "currentEmploymentType", label: "Beschäftigungsumfang", type: "select",
      options: CURRENT_EMPLOYMENT_TYPE_OPTIONS, required: true,
      visible: (v) => status(v) === "employed",
    },
    {
      name: "apprenticeshipCompanyName", label: "Ausbildungsbetrieb", type: "text", maxLength: 100, required: true,
      visible: (v) => status(v) === "apprentice",
    },
    { name: "hasSecondaryEmployment", label: "Aktuelle Nebenbeschäftigung", type: "select", options: HAS_SECONDARY_EMPLOYMENT_OPTIONS },
    {
      name: "secondaryEmploymentType", label: "Art der Nebenbeschäftigung", type: "select",
      options: SECONDARY_EMPLOYMENT_TYPE_OPTIONS, required: true,
      visible: (v) => v.hasSecondaryEmployment === "yes",
    },
    {
      name: "secondaryEmploymentOther", label: "Sonstige Nebenbeschäftigung", type: "text", maxLength: 100, required: true,
      visible: (v) => v.hasSecondaryEmployment === "yes" && v.secondaryEmploymentType === "other",
    },
    {
      name: "secondaryEmployerName", label: "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)", type: "text",
      maxLength: 100, required: true, visible: secondaryTyped,
    },
    {
      name: "hadTempAgencyEmployment18m",
      label: "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)",
      type: "select",
      options: YES_NO_OPTIONS,
    },
    {
      name: "priorAgencyEmployerName", label: "Personaldienstleister (Arbeitgeber)", type: "text", maxLength: 100,
      required: true, visible: (v) => v.hadTempAgencyEmployment18m === "yes",
    },
    {
      name: "priorAgencyFrom", label: "Von", type: "date", required: true,
      visible: (v) => v.hadTempAgencyEmployment18m === "yes",
    },
    {
      name: "priorAgencyTo", label: "Bis", type: "date", required: true,
      visible: (v) => v.hadTempAgencyEmployment18m === "yes",
    },
    {
      name: "priorAgencyClientName", label: "Kunde / Einsatzbetrieb", type: "text", maxLength: 100, required: true,
      visible: (v) => v.hadTempAgencyEmployment18m === "yes",
    },
    { name: "hadShortTermEmploymentThisYear", label: "Kurzfristige Beschäftigung", type: "select", options: YES_NO_OPTIONS },
    {
      name: "shortTermEmploymentDays", label: "Tage kurzfristiger Beschäftigung", type: "number", required: true,
      visible: (v) => v.hadShortTermEmploymentThisYear === "yes",
    },
    { name: "desiredStartDate", label: "Frühestmöglicher Eintrittstermin", type: "date" },
  ],
  bank: [
    { name: "accountHolder", label: "Kontoinhaber", type: "text", maxLength: 100, required: true },
    { name: "iban", label: "IBAN", type: "text", maxLength: 42, required: true, autoComplete: "off" },
  ],
  tax: [
    { name: "taxId", label: "Steuer-ID", type: "text", maxLength: 20, autoComplete: "off" },
    {
      name: "taxIdProvidedToOtherEmployer",
      label: "Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet",
      type: "select",
      options: YES_NO_OPTIONS,
    },
  ],
  insurance: [
    { name: "socialSecurityNumber", label: "Sozialversicherungsnummer", type: "text", maxLength: 20, autoComplete: "off" },
    { name: "insuranceType", label: "Versicherungsart", type: "select", options: INSURANCE_TYPE_OPTIONS, required: true },
    { name: "insuranceStatus", label: "Versicherungsstatus", type: "select", options: INSURANCE_STATUS_OPTIONS, required: true },
    { name: "providerName", label: "Krankenkasse", type: "text", maxLength: 150, required: true },
  ],
  residence: [
    { name: "residencePermitValidUntil", label: "Aufenthaltstitel gültig bis", type: "date" },
    { name: "workPermitValidUntil", label: "Arbeitserlaubnis gültig bis", type: "date" },
  ],
};
