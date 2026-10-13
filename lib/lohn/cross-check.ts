import {
  buildCanonicalTargets,
  buildStreetAddress,
  type CanonicalTargets,
  type PpExportFields,
} from "@/lib/zvoove/outbound/canonicalize";
import { formatGenderLabel, formatMaritalStatusLabel } from "@/lib/office/applicant-detail-labels";

/**
 * The Lohn cross-check view model: exactly the fields Office's Zvoove
 * export transfers (lib/zvoove/outbound/pp-fields.ts + canonicalize.ts),
 * grouped for side-by-side comparison with Zvoove PDL. Nothing outside
 * the export is shown — no employment, tax id or social security number,
 * none of which are part of the export.
 *
 * `sent` is derived from buildCanonicalTargets(), the same function the
 * export itself uses, so this view cannot drift from what is transferred:
 *   - a value is shown in `sent` only when the export would write it;
 *   - null means "the export leaves the Zvoove value untouched" (field
 *     empty in PowerPeople, or no proven mapping, e.g. gender "Keine
 *     Angabe").
 *
 * The one exception is the Bankverbindung group: when the caller passes the
 * applicant's bank details (BANK-02) it also lists Kontoinhaber, Bankname and BIC
 * so that Lohn has the complete banking information in ONE card next to the
 * IBAN. Those three rows are informational: the export never writes them, so
 * their `sent` is always null and their note says so. Without that argument the
 * group is exactly the export comparison it always was.
 *
 * The Aufenthalt (work permit) comparison only applies to explicitly
 * non-EU applicants (isEuCitizen === false). For an EU applicant and for a
 * still-undetermined (NULL) one the whole group is omitted, matching the
 * Office Aufenthalt section and the Lohn Aufenthalt profile card.
 */
export type CrossCheckRow = {
  label: string;
  /** Value as stored in PowerPeople, null when empty. */
  powerpeople: string | null;
  /** Value the export writes to Zvoove, null when the export does not write this field. */
  sent: string | null;
  /** Why `sent` is empty although the field is not (explains "not transferred" to the reader). */
  note?: string;
};

export type CrossCheckGroup = {
  key: "person" | "contact" | "address" | "bank" | "permit";
  title: string;
  rows: CrossCheckRow[];
};

/** Banking details that are shown in the Bankverbindung group but never exported (BANK-02). */
export type CrossCheckBank = {
  accountHolder: string | null;
  /** Identified bank name, or the neutral wording for "not identified"; null when there is nothing to show. */
  bankName: string | null;
  /** BIC, or the neutral wording; null when there is nothing to show. */
  bic: string | null;
};

export const NOT_EXPORTED_NOTE = "Wird nicht an Zvoove übertragen.";

export type CrossCheckResult = {
  groups: CrossCheckGroup[];
  /** True when the export itself would currently refuse this applicant (invalid IBAN / unmappable country). */
  exportBlocked: boolean;
};

const ZVOOVE_GENDER_LABELS: Record<string, string> = { Male: "Männlich", Female: "Weiblich", Diverse: "Divers" };
const ZVOOVE_MARITAL_LABELS: Record<string, string> = { NotMarried: "Ledig / Sonstiges", Married: "Verheiratet" };

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isoDateToGerman(value: string | null): string | null {
  if (value === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
}

function groupIban(value: string | null): string | null {
  return value === null ? null : (value.replace(/\s+/g, "").match(/.{1,4}/g) ?? []).join(" ");
}

export function buildCrossCheck(
  pp: PpExportFields,
  resourceType: "candidate" | "employee" | null,
  isEuCitizen: boolean | null,
  bank?: CrossCheckBank,
): CrossCheckResult {
  const built = buildCanonicalTargets(pp);
  const targets: CanonicalTargets = built.success ? built.targets : {};
  const address = targets.address ?? {};

  const street = clean(pp.street);
  const houseNumber = clean(pp.houseNumber);
  const ppStreet =
    street || houseNumber
      ? buildStreetAddress(street ?? "", houseNumber ?? "", pp.addressAddition)
      : null;

  const gender = clean(pp.gender);
  const marital = clean(pp.maritalStatus);

  const groups: CrossCheckGroup[] = [
    {
      key: "person",
      title: "Persönliche Daten",
      rows: [
        { label: "Geburtsdatum", powerpeople: isoDateToGerman(clean(pp.dateOfBirth)), sent: isoDateToGerman(targets.birthDate ?? null) },
        { label: "Geburtsort", powerpeople: clean(pp.placeOfBirth), sent: targets.birthPlace ?? null },
        {
          label: "Geburtsland",
          powerpeople: clean(pp.countryOfBirth),
          sent: targets.birthCountryCode ? `${clean(pp.countryOfBirth)} (${targets.birthCountryCode})` : null,
        },
        {
          label: "Staatsangehörigkeit",
          powerpeople: clean(pp.nationality),
          sent: targets.citizenshipCountryCode ? `${clean(pp.nationality)} (${targets.citizenshipCountryCode})` : null,
        },
        {
          // PP "Herr"/"Frau" -> Zvoove "Mr"/"Mrs" (targets.salutation, from
          // the export's own mapping). NULL (historical applicants) shows
          // empty on both sides; no value is invented.
          label: "Anrede",
          powerpeople: clean(pp.salutation),
          sent: targets.salutation ?? null,
        },
        {
          label: "Geschlecht",
          powerpeople: gender ? formatGenderLabel(gender) : null,
          sent: targets.gender ? (ZVOOVE_GENDER_LABELS[targets.gender] ?? targets.gender) : null,
        },
        {
          label: "Familienstand",
          powerpeople: marital ? formatMaritalStatusLabel(marital) : null,
          sent: targets.maritalStatus ? (ZVOOVE_MARITAL_LABELS[targets.maritalStatus] ?? targets.maritalStatus) : null,
        },
      ],
    },
    {
      key: "contact",
      title: "Kontakt",
      rows: [
        { label: "E-Mail", powerpeople: clean(pp.email), sent: targets.email ?? null },
        { label: "Telefon", powerpeople: clean(pp.contactPhone), sent: address.phone1 ?? null },
      ],
    },
    {
      key: "address",
      title: "Adresse",
      rows: [
        { label: "Straße und Hausnummer", powerpeople: ppStreet, sent: address.streetAddress ?? null },
        { label: "Postleitzahl", powerpeople: clean(pp.postalCode), sent: address.zipCode ?? null },
        { label: "Ort", powerpeople: clean(pp.city), sent: address.cityName ?? null },
        {
          label: "Land",
          powerpeople: clean(pp.country),
          sent: address.countryCode ? `${clean(pp.country)} (${address.countryCode})` : null,
        },
      ],
    },
    {
      key: "bank",
      title: "Bankverbindung",
      rows: [
        ...(bank ? [{ label: "Kontoinhaber", powerpeople: clean(bank.accountHolder), sent: null, note: NOT_EXPORTED_NOTE }] : []),
        { label: "IBAN", powerpeople: groupIban(clean(pp.iban)), sent: groupIban(targets.iban ?? null) },
        ...(bank
          ? [
              { label: "Bankname", powerpeople: bank.bankName, sent: null, note: NOT_EXPORTED_NOTE },
              { label: "BIC", powerpeople: bank.bic, sent: null, note: NOT_EXPORTED_NOTE },
            ]
          : []),
      ],
    },
  ];

  if (isEuCitizen === false) {
    groups.push({
      key: "permit",
      title: "Aufenthalt",
      rows: [
        {
          label: "Arbeitserlaubnis gültig bis",
          powerpeople: isoDateToGerman(clean(pp.workPermitValidUntil)),
          // workPermitDate exists on the candidate contract only; the
          // export never sends it for an employee.
          sent: resourceType === "employee" ? null : isoDateToGerman(targets.workPermitDate ?? null),
          note: resourceType === "employee" ? "Wird für Mitarbeiter:innen nicht an Zvoove übertragen." : undefined,
        },
      ],
    });
  }

  return { groups, exportBlocked: !built.success };
}
