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

export type PersonalDataInput = {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  placeOfBirth?: string;
  countryOfBirth?: string;
  nationality: string;
  gender?: string;
  maritalStatus?: string;
};

export async function fillPersonalDataStep(page: Page, input: PersonalDataInput): Promise<void> {
  await page.getByLabel("Vorname", { exact: false }).fill(input.firstName);
  await page.getByLabel("Nachname", { exact: false }).fill(input.lastName);
  await page.getByLabel("Geburtsdatum", { exact: false }).fill(input.dateOfBirth);
  if (input.placeOfBirth) {
    await page.getByLabel("Geburtsort", { exact: false }).fill(input.placeOfBirth);
  }
  if (input.countryOfBirth) {
    await selectFromCombobox(page, "Geburtsland", input.countryOfBirth);
  }
  await selectFromCombobox(page, "Staatsangehörigkeit", input.nationality);
  if (input.gender) {
    await page.getByLabel("Geschlecht", { exact: false }).selectOption({ label: input.gender });
  }
  if (input.maritalStatus) {
    await page.getByLabel("Familienstand", { exact: false }).selectOption({ label: input.maritalStatus });
  }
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
    .getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/)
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
}

export type BankDetailsInput = {
  accountHolder: string;
  iban: string;
  taxId?: string;
};

export async function fillBankTaxStep(page: Page, input: BankDetailsInput): Promise<void> {
  await page.getByLabel("Kontoinhaber", { exact: false }).fill(input.accountHolder);
  await page.getByLabel("IBAN", { exact: false }).fill(input.iban);
  if (input.taxId) {
    await page.getByLabel("Steuer-ID", { exact: false }).fill(input.taxId);
  }
}

export type AdditionalInfoInput = {
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  hasResidencePermit?: "Ja" | "Nein";
  hasWorkPermit?: "Ja" | "Nein";
  permitValidUntil?: string;
};

export async function fillAdditionalInfoStep(page: Page, input: AdditionalInfoInput): Promise<void> {
  await page.getByLabel("Versicherungsart", { exact: false }).selectOption({ label: input.insuranceType });
  await page
    .getByLabel("Versicherungsstatus", { exact: false })
    .selectOption({ label: input.insuranceStatus });
  await page.getByLabel("Name der Krankenkasse", { exact: false }).fill(input.providerName);
  if (input.hasResidencePermit) {
    await page
      .getByLabel(/gültigen Aufenthaltstitel/)
      .selectOption({ label: input.hasResidencePermit });
  }
  if (input.hasWorkPermit) {
    await page
      .getByLabel(/gültige Arbeitserlaubnis/)
      .selectOption({ label: input.hasWorkPermit });
  }
  if (input.permitValidUntil) {
    await page.getByLabel("Gültig bis", { exact: false }).fill(input.permitValidUntil);
  }
}

export async function clickSaveAndContinue(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Speichern und weiter" }).click();
}
