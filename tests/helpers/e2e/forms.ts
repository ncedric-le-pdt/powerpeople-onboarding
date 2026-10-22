import type { Page } from "@playwright/test";

/**
 * Fills and selects an option from components/ui/searchable-combobox.tsx
 * (nationality, country of birth, address country). Clicking then
 * filling opens the list and filters it (matches the real component's
 * own onFocus/onChange behavior); the first rendered option is clicked
 * positionally rather than by re-matching the typed search text against
 * its label, since the combobox's displayed label can legitimately
 * differ from what was typed (e.g. nationality prefers the German
 * demonym "Deutsch" for a search of "Deutschland" — see
 * lib/data/countries.ts). Callers are expected to type a search term
 * specific enough to filter to exactly one match.
 */
export async function selectFromCombobox(
  page: Page,
  labelText: string,
  searchTerm: string,
): Promise<void> {
  // role=combobox (not getByLabel) — the open listbox itself also
  // carries a matching aria-label, and getByLabel matches both a
  // <label for> association and a bare aria-label, causing a strict-mode
  // ambiguity between the input and its own open dropdown.
  const combobox = page.getByRole("combobox", { name: labelText, exact: true });
  await combobox.click();
  await combobox.fill(searchTerm);
  const listbox = page.getByRole("listbox", { name: labelText });
  await listbox.waitFor({ state: "visible" });
  await listbox.getByRole("option").first().click();
}

// Geburtsdatum is a <fieldset><legend>Geburtsdatum</legend> grouping
// three independently-labeled segments (Tag/Monat/Jahr) — see
// components/onboarding/date-of-birth-input.tsx. No single "Geburtsdatum"
// input exists any more to .fill() directly.
export async function fillDateOfBirth(page: Page, isoDate: string): Promise<void> {
  const [year, month, day] = isoDate.split("-");
  const group = page.getByRole("group", { name: "Geburtsdatum" });
  await group.getByLabel("Tag", { exact: false }).selectOption(day);
  await group.getByLabel("Monat", { exact: false }).selectOption(month);
  await group.getByLabel("Jahr", { exact: false }).fill(year);
}

// Mannheim pilot ticket: every field on this step is now mandatory —
// placeOfBirth/countryOfBirth/gender/maritalStatus are no longer
// optional here either, matching lib/onboarding/personal-data-schema.ts.
// branch/Standort (branch-access-control ticket) is required the same
// way, using the same native-select pattern as gender/maritalStatus.
export type PersonalDataInput = {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  placeOfBirth: string;
  countryOfBirth: string;
  nationality: string;
  salutation: string;
  gender: string;
  maritalStatus: string;
  branch: string;
};

export async function fillPersonalDataStep(page: Page, input: PersonalDataInput): Promise<void> {
  await page.getByLabel("Anrede", { exact: false }).selectOption({ label: input.salutation });
  await page.getByLabel("Vorname", { exact: false }).fill(input.firstName);
  await page.getByLabel("Nachname", { exact: false }).fill(input.lastName);
  await fillDateOfBirth(page, input.dateOfBirth);
  await page.getByLabel("Geburtsort", { exact: false }).fill(input.placeOfBirth);
  await selectFromCombobox(page, "Geburtsland", input.countryOfBirth);
  await selectFromCombobox(page, "Staatsangehörigkeit", input.nationality);
  await page.getByLabel("Geschlecht", { exact: false }).selectOption({ label: input.gender });
  await page.getByLabel("Familienstand", { exact: false }).selectOption({ label: input.maritalStatus });
  await page.getByLabel("Standort", { exact: false }).selectOption({ label: input.branch });
}

export type AddressInput = {
  street: string;
  houseNumber: string;
  addressAddition?: string;
  postalCode: string;
  city: string;
  country: string;
  contactPhone: string;
};

export async function fillAddressStep(page: Page, input: AddressInput): Promise<void> {
  await page.getByLabel("Straße", { exact: false }).fill(input.street);
  await page.getByLabel("Hausnummer", { exact: false }).fill(input.houseNumber);
  if (input.addressAddition) {
    await page.getByLabel("Adresszusatz", { exact: false }).fill(input.addressAddition);
  }
  await page.getByLabel("Postleitzahl", { exact: false }).fill(input.postalCode);
  await page.getByLabel("Stadt", { exact: false }).fill(input.city);
  await selectFromCombobox(page, "Land", input.country);
  await page.getByLabel("Telefonnummer", { exact: false }).fill(input.contactPhone);
}

export type EmploymentInput = {
  currentStatus: string;
  otherCurrentStatus?: string;
  apprenticeshipCompanyName?: string;
  desiredStartDate?: string;
  hasSecondaryEmployment: "Ja" | "Nein";
  secondaryEmploymentType?: string;
  secondaryEmploymentOther?: string;
  // Employer / training company of the Nebenbeschäftigung (required once a type is chosen).
  secondaryEmployerName?: string;
  // T2 — Hauptbeschäftigung/Werkstudent employer, Beschäftigungsumfang.
  currentEmployerName?: string;
  currentEmploymentType?: "Vollzeit" | "Teilzeit";
  // T2 — Vorbeschäftigung über Personaldienstleister: "Nein" by default.
  priorAgency?: { employerName: string; from: string; to: string; clientName: string };
  // T2 — Kurzfristige Beschäftigung im aktuellen Jahr: "Nein" by default.
  shortTermEmploymentDays?: number;
};

export async function fillEmploymentStep(page: Page, input: EmploymentInput): Promise<void> {
  await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: input.currentStatus });
  if (input.otherCurrentStatus) {
    await page.getByLabel("Sonstiger Status", { exact: false }).fill(input.otherCurrentStatus);
  }
  if (input.apprenticeshipCompanyName) {
    await page
      .getByLabel("Name des Ausbildungsbetriebs", { exact: false })
      .fill(input.apprenticeshipCompanyName);
  }
  if (input.desiredStartDate) {
    await page
      .getByLabel("Frühestmöglicher Eintrittstermin", { exact: false })
      .fill(input.desiredStartDate);
  }
  await page
    .getByLabel(/Üben Sie aktuell eine Nebenbeschäftigung aus/)
    .selectOption({ label: input.hasSecondaryEmployment });
  if (input.secondaryEmploymentType) {
    await page
      .getByLabel("Art der bestehenden Beschäftigung", { exact: false })
      .selectOption({ label: input.secondaryEmploymentType });
  }
  if (input.secondaryEmploymentOther) {
    await page
      .getByLabel("Sonstige Beschäftigungsart", { exact: false })
      .fill(input.secondaryEmploymentOther);
  }
  if (input.secondaryEmployerName) {
    await page
      .getByLabel("Name des Arbeitgebers / Ausbildungsbetriebs", { exact: false })
      .fill(input.secondaryEmployerName);
  }
  if (input.currentEmployerName) {
    await page.getByLabel(/^Name des Arbeitgebers\s*\*?$/).fill(input.currentEmployerName);
  }
  if (input.currentEmploymentType) {
    await page
      .getByLabel("Beschäftigungsumfang", { exact: false })
      .selectOption({ label: input.currentEmploymentType });
  }
  await page
    .getByLabel(/Personaldienstleistungsunternehmen \(Zeitarbeit\) beschäftigt/)
    .selectOption({ label: input.priorAgency ? "Ja" : "Nein" });
  if (input.priorAgency) {
    await page
      .getByLabel("Name des Personaldienstleistungsunternehmens", { exact: false })
      .fill(input.priorAgency.employerName);
    await page.getByLabel("Beschäftigt von", { exact: false }).fill(input.priorAgency.from);
    await page.getByLabel("Beschäftigt bis", { exact: false }).fill(input.priorAgency.to);
    await page.getByLabel("Kunde / Einsatzbetrieb", { exact: false }).fill(input.priorAgency.clientName);
  }
  await page
    .getByLabel(/^Waren Sie im Jahr \d{4} bereits kurzfristig beschäftigt\?/)
    .selectOption({ label: input.shortTermEmploymentDays !== undefined ? "Ja" : "Nein" });
  if (input.shortTermEmploymentDays !== undefined) {
    await page
      .getByLabel(/Wie viele Tage waren Sie im Jahr \d{4}/)
      .fill(String(input.shortTermEmploymentDays));
  }
}

export type BankDetailsInput = {
  accountHolder: string;
  iban: string;
  taxId?: string;
  /** The mandatory Steuer-ID follow-up question; the helper answers "Nein" unless told otherwise. */
  taxIdProvidedToOtherEmployer?: "Ja" | "Nein" | null;
  socialSecurityNumber?: string;
};

export async function fillBankTaxStep(page: Page, input: BankDetailsInput): Promise<void> {
  await page.getByLabel("Kontoinhaber", { exact: false }).fill(input.accountHolder);
  await page.getByLabel("IBAN", { exact: false }).fill(input.iban);
  if (input.taxId) {
    await page.getByLabel("Steuer-ID", { exact: false }).fill(input.taxId);
  }
  // null = deliberately leave the question unanswered (to test the refusal).
  if (input.taxIdProvidedToOtherEmployer !== null) {
    await page
      .getByLabel(/^Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben/)
      .selectOption({ label: input.taxIdProvidedToOtherEmployer ?? "Nein" });
  }
  if (input.socialSecurityNumber) {
    await page.getByLabel("Sozialversicherungsnummer").fill(input.socialSecurityNumber);
  }
}

export type AdditionalInfoInput = {
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  residencePermitValidUntil?: string;
  workPermitValidUntil?: string;
};

export async function fillAdditionalInfoStep(page: Page, input: AdditionalInfoInput): Promise<void> {
  await page.getByLabel("Versicherungsart", { exact: false }).selectOption({ label: input.insuranceType });
  await page
    .getByLabel("Versicherungsstatus", { exact: false })
    .selectOption({ label: input.insuranceStatus });
  await page.getByLabel("Name der Krankenkasse", { exact: false }).fill(input.providerName);
  if (input.residencePermitValidUntil) {
    await page.getByLabel("Aufenthaltstitel gültig bis", { exact: false }).fill(input.residencePermitValidUntil);
  }
  if (input.workPermitValidUntil) {
    await page.getByLabel("Arbeitserlaubnis gültig bis", { exact: false }).fill(input.workPermitValidUntil);
  }
}

export async function clickSaveAndContinue(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Speichern und weiter" }).click();
}
