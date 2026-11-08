import { normalizeIban, isValidIban } from "@/lib/utils/iban";
import { getCountryCodeByName } from "@/lib/data/country-utils";
import { resolveLegacyGenderValue, resolveLegacyMaritalStatusValue } from "@/lib/onboarding/personal-data-options";
import { ZVOOVE_ISO2_CODES, type ZvooveIso2Code } from "./schemas/iso2-code";
import type { ZvooveGender, ZvooveMaritalStatus, ZvooveSalutation } from "./schemas/person-enums";
import type { ZvooveCandidateFull } from "./schemas/candidate-full";
import type { ZvooveEmployeeFull } from "./schemas/employee-full";
import type { ExportFieldName } from "./errors";

// PowerPeople's own country catalog and Zvoove's Iso2Code enum are
// different closed sets that happen to overlap heavily, not the same
// list under two names (see schemas/iso2-code.ts) — PP's catalog
// contains codes (e.g. Taiwan -> TW, Kosovo -> XK) that Zvoove's real
// contract does not accept. A code resolved from PP's own catalog must
// therefore still be checked against Zvoove's enum before being treated
// as a usable target — a hit in PP's catalog alone is not sufficient.
const ZVOOVE_ISO2_CODE_SET = new Set<string>(ZVOOVE_ISO2_CODES);

/**
 * The single PP country-name -> Zvoove Iso2Code resolution, shared by
 * address.countryCode, birthCountryCode and citizenshipCountryCode — all
 * three store the same German country NAME from the same catalog. Returns
 * null identically whether the name is absent from PP's own catalog OR
 * present but resolves to a code Zvoove's Iso2Code enum doesn't accept
 * (e.g. Kosovo -> XK) — both are "cannot represent this country in
 * Zvoove," and the caller fails the export closed rather than ever
 * sending a substitute code.
 */
export function resolveZvooveCountryCode(countryName: string): ZvooveIso2Code | null {
  const code = getCountryCodeByName(countryName);
  return code && ZVOOVE_ISO2_CODE_SET.has(code) ? (code as ZvooveIso2Code) : null;
}

// Only mappings whose meaning is unambiguous against Zvoove's closed
// Gender enum. "Keine Angabe" is deliberately absent: the contract does
// not establish that `Indefinite` means "declined to answer", so an
// unmapped value preserves the existing Zvoove gender instead.
const ZVOOVE_GENDER_BY_PP_VALUE: Record<string, ZvooveGender> = {
  Männlich: "Male",
  Weiblich: "Female",
  Divers: "Diverse",
};

// Only mappings whose meaning is unambiguous against Zvoove's closed
// MaritalStatus enum. "Geschieden" is deliberately absent until it is
// established whether Zvoove's `NotMarried` means "ledig" specifically or
// "not married" generally; `Unknown` is never a PP-produced target.
const ZVOOVE_MARITAL_STATUS_BY_PP_VALUE: Record<string, ZvooveMaritalStatus> = {
  Ledig: "NotMarried",
  Verheiratet: "Married",
};

// Own-property lookup only, so an inherited key (e.g. "constructor") can
// never resolve to a mapping.
function lookupOwn<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * PP gender -> Zvoove Gender, or undefined ("PP has nothing proven to say
 * — preserve Zvoove's value"). Legacy English values are normalized
 * through the same resolver the personal-data form uses on load, so e.g.
 * "female" maps exactly like "Weiblich".
 */
export function mapGenderToZvoove(value: string | null | undefined): ZvooveGender | undefined {
  const trimmed = value?.trim();
  return trimmed ? lookupOwn(ZVOOVE_GENDER_BY_PP_VALUE, resolveLegacyGenderValue(trimmed)) : undefined;
}

// Anrede (Ticket #79). Proven read-only against the production candidate
// API: an existing female candidate carries `salutation: "Mrs"` (with
// `gender: "Female"`), so Zvoove's `salutation` is the English
// "Mr"/"Mrs" form. Deliberately independent of gender, and
// `letterSalutation` is never written. Anything other than PP's two
// canonical values (including NULL for pre-feature applicants) is not a
// target, so the existing Zvoove salutation is preserved.
const ZVOOVE_SALUTATION_BY_PP_VALUE: Record<string, ZvooveSalutation> = {
  Herr: "Mr",
  Frau: "Mrs",
};

/** PP Anrede -> Zvoove salutation, or undefined (preserve Zvoove's value). */
export function mapSalutationToZvoove(value: string | null | undefined): ZvooveSalutation | undefined {
  const trimmed = value?.trim();
  return trimmed ? lookupOwn(ZVOOVE_SALUTATION_BY_PP_VALUE, trimmed) : undefined;
}

/** PP marital status -> Zvoove MaritalStatus, or undefined (preserve Zvoove's value). */
export function mapMaritalStatusToZvoove(value: string | null | undefined): ZvooveMaritalStatus | undefined {
  const trimmed = value?.trim();
  return trimmed ? lookupOwn(ZVOOVE_MARITAL_STATUS_BY_PP_VALUE, resolveLegacyMaritalStatusValue(trimmed)) : undefined;
}

// PowerPeople source fields the export ever reads (Ticket T9.2) — a
// plain read model, not tied to any one RPC/query shape. `email` is
// non-nullable (applicants.email itself is NOT NULL); everything else
// mirrors applicant_profiles' own nullable columns exactly.
export type PpExportFields = {
  dateOfBirth: string | null;
  placeOfBirth: string | null;
  email: string;
  contactPhone: string | null;
  street: string | null;
  houseNumber: string | null;
  addressAddition: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;
  iban: string | null;
  workPermitValidUntil: string | null;
  countryOfBirth: string | null;
  nationality: string | null;
  salutation: string | null;
  gender: string | null;
  maritalStatus: string | null;
};

export type CanonicalAddressTargets = {
  phone1?: string;
  zipCode?: string;
  cityName?: string;
  countryCode?: string;
  streetAddress?: string;
};

// A key present means "PP intends to overlay this value"; a key absent
// means "PP has nothing to say — preserve whatever Zvoove already has."
// Never conflate "absent" with an empty string or null value.
export type CanonicalTargets = {
  birthDate?: string;
  birthPlace?: string;
  email?: string;
  iban?: string;
  workPermitDate?: string;
  birthCountryCode?: ZvooveIso2Code;
  citizenshipCountryCode?: ZvooveIso2Code;
  salutation?: ZvooveSalutation;
  gender?: ZvooveGender;
  maritalStatus?: ZvooveMaritalStatus;
  address?: CanonicalAddressTargets;
};

export type BuildCanonicalTargetsResult =
  | { success: true; targets: CanonicalTargets; fieldNames: ExportFieldName[] }
  | { success: false; errorCode: "invalid_country_mapping" | "invalid_iban" };

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

// Case/whitespace/punctuation-insensitive form used only to detect
// duplicated address parts — never for the emitted value.
function addressKey(value: string): string {
  return value.toLowerCase().replace(/[\s,.;]+/g, " ").trim();
}

/**
 * Street + house number (+ addition). Source data sometimes already
 * carries the house number in the street field or repeats the full
 * address in the addition; those duplicates are dropped so the result
 * isn't inflated past the 42-char Zvoove limit. Genuine additions
 * (floor, apartment, c/o, …) are always kept.
 */
export function buildStreetAddress(street: string, houseNumber: string, addressAddition: string | null): string {
  const streetTrimmed = street.trim();
  const numberTrimmed = houseNumber.trim();
  const streetKey = addressKey(streetTrimmed);
  const numberKey = addressKey(numberTrimmed);
  const streetHasNumber = numberKey !== "" && (streetKey === numberKey || streetKey.endsWith(` ${numberKey}`));
  const base = (streetHasNumber ? streetTrimmed : `${streetTrimmed} ${numberTrimmed}`).trim();
  const addition = addressAddition?.trim();
  if (!addition || addressKey(addition) === addressKey(base)) return base;
  return `${base}, ${addition}`;
}

/**
 * Computes the canonical, PP-owned target values actually intended for
 * this export — fails closed (never invents/guesses) on a non-empty
 * country (address country, country of birth or nationality) that
 * doesn't map to a known Iso2Code, or a non-empty IBAN that doesn't pass
 * the repository's own checksum validation. gender/maritalStatus become
 * targets only for a proven mapping — anything else (empty, "Keine
 * Angabe", "Geschieden", unrecognized) is simply not a target, so the
 * existing Zvoove value is preserved and the field is never reported in
 * attempted_fields. Every other field is a plain trim-if-present;
 * street/houseNumber contribute a streetAddress target only when BOTH
 * are non-empty, per the locked compound-address rule — never partially.
 */
export function buildCanonicalTargets(pp: PpExportFields): BuildCanonicalTargetsResult {
  const targets: CanonicalTargets = {};
  const fieldNames: ExportFieldName[] = [];

  const birthDate = nonEmpty(pp.dateOfBirth);
  if (birthDate) {
    targets.birthDate = birthDate;
    fieldNames.push("birthDate");
  }

  const birthPlace = nonEmpty(pp.placeOfBirth);
  if (birthPlace) {
    targets.birthPlace = birthPlace;
    fieldNames.push("birthPlace");
  }

  const email = nonEmpty(pp.email);
  if (email) {
    targets.email = email;
    fieldNames.push("email");
  }

  const rawIban = nonEmpty(pp.iban);
  if (rawIban) {
    const normalized = normalizeIban(rawIban);
    if (!isValidIban(normalized)) {
      return { success: false, errorCode: "invalid_iban" };
    }
    targets.iban = normalized;
    fieldNames.push("iban");
  }

  const workPermitDate = nonEmpty(pp.workPermitValidUntil);
  if (workPermitDate) {
    targets.workPermitDate = workPermitDate;
    fieldNames.push("workPermitDate");
  }

  const countryOfBirth = nonEmpty(pp.countryOfBirth);
  if (countryOfBirth) {
    const code = resolveZvooveCountryCode(countryOfBirth);
    if (!code) {
      return { success: false, errorCode: "invalid_country_mapping" };
    }
    targets.birthCountryCode = code;
    fieldNames.push("birthCountryCode");
  }

  const nationality = nonEmpty(pp.nationality);
  if (nationality) {
    const code = resolveZvooveCountryCode(nationality);
    if (!code) {
      return { success: false, errorCode: "invalid_country_mapping" };
    }
    targets.citizenshipCountryCode = code;
    fieldNames.push("citizenshipCountryCode");
  }

  const salutation = mapSalutationToZvoove(pp.salutation);
  if (salutation) {
    targets.salutation = salutation;
    fieldNames.push("salutation");
  }

  const gender = mapGenderToZvoove(pp.gender);
  if (gender) {
    targets.gender = gender;
    fieldNames.push("gender");
  }

  const maritalStatus = mapMaritalStatusToZvoove(pp.maritalStatus);
  if (maritalStatus) {
    targets.maritalStatus = maritalStatus;
    fieldNames.push("maritalStatus");
  }

  const address: CanonicalAddressTargets = {};

  const phone1 = nonEmpty(pp.contactPhone);
  if (phone1) {
    address.phone1 = phone1;
    fieldNames.push("address.phone1");
  }

  const zipCode = nonEmpty(pp.postalCode);
  if (zipCode) {
    address.zipCode = zipCode;
    fieldNames.push("address.zipCode");
  }

  const cityName = nonEmpty(pp.city);
  if (cityName) {
    address.cityName = cityName;
    fieldNames.push("address.cityName");
  }

  const countryName = nonEmpty(pp.country);
  if (countryName) {
    // Fails closed rather than surfacing as a generic downstream
    // request-validation failure caught only at PUT time.
    const code = resolveZvooveCountryCode(countryName);
    if (!code) {
      return { success: false, errorCode: "invalid_country_mapping" };
    }
    address.countryCode = code;
    fieldNames.push("address.countryCode");
  }

  const street = nonEmpty(pp.street);
  const houseNumber = nonEmpty(pp.houseNumber);
  if (street && houseNumber) {
    address.streetAddress = buildStreetAddress(street, houseNumber, pp.addressAddition);
    fieldNames.push("address.streetAddress");
  }

  if (Object.keys(address).length > 0) {
    targets.address = address;
  }

  return { success: true, targets, fieldNames };
}

// The fresh-GET side of the same canonical comparison — normalizes the
// existing Zvoove values the same way targets are normalized, so the
// no-op comparison and post-write verification are always apples to
// apples (never comparing a normalized target against a raw existing
// value).
export type CanonicalCurrentValues = {
  birthDate?: string;
  birthPlace?: string;
  email?: string;
  iban?: string;
  workPermitDate?: string;
  birthCountryCode?: string;
  citizenshipCountryCode?: string;
  salutation?: string;
  gender?: string;
  maritalStatus?: string;
  address?: CanonicalAddressTargets;
};

export function canonicalizeCurrent(current: {
  birthDate?: string | null;
  birthPlace?: string | null;
  email?: string | null;
  iban?: string | null;
  workPermitDate?: string | null;
  birthCountryCode?: string | null;
  citizenshipCountryCode?: string | null;
  salutation?: string | null;
  gender?: string | null;
  maritalStatus?: string | null;
  address?: {
    phone1?: string | null;
    zipCode?: string | null;
    cityName?: string | null;
    countryCode?: string | null;
    streetAddress?: string | null;
  } | null;
}): CanonicalCurrentValues {
  const result: CanonicalCurrentValues = {};
  const birthDate = nonEmpty(current.birthDate);
  if (birthDate) result.birthDate = birthDate;
  const birthPlace = nonEmpty(current.birthPlace);
  if (birthPlace) result.birthPlace = birthPlace;
  const email = nonEmpty(current.email);
  if (email) result.email = email;
  const iban = nonEmpty(current.iban);
  if (iban) result.iban = normalizeIban(iban);
  const workPermitDate = nonEmpty(current.workPermitDate);
  if (workPermitDate) result.workPermitDate = workPermitDate;
  const birthCountryCode = nonEmpty(current.birthCountryCode);
  if (birthCountryCode) result.birthCountryCode = birthCountryCode;
  const citizenshipCountryCode = nonEmpty(current.citizenshipCountryCode);
  if (citizenshipCountryCode) result.citizenshipCountryCode = citizenshipCountryCode;
  const salutation = nonEmpty(current.salutation);
  if (salutation) result.salutation = salutation;
  const gender = nonEmpty(current.gender);
  if (gender) result.gender = gender;
  const maritalStatus = nonEmpty(current.maritalStatus);
  if (maritalStatus) result.maritalStatus = maritalStatus;

  if (current.address) {
    const address: CanonicalAddressTargets = {};
    const phone1 = nonEmpty(current.address.phone1);
    if (phone1) address.phone1 = phone1;
    const zipCode = nonEmpty(current.address.zipCode);
    if (zipCode) address.zipCode = zipCode;
    const cityName = nonEmpty(current.address.cityName);
    if (cityName) address.cityName = cityName;
    const countryCode = nonEmpty(current.address.countryCode);
    if (countryCode) address.countryCode = countryCode;
    const streetAddress = nonEmpty(current.address.streetAddress);
    if (streetAddress) address.streetAddress = streetAddress;
    if (Object.keys(address).length > 0) result.address = address;
  }

  return result;
}

/**
 * Canonicalized current values of every PP-owned candidate field — the
 * single definition shared by the pre-write no-op comparison (above) and
 * export-service.ts's post-write verification read-back, so the two can
 * never silently compare different field sets. Lives here (pure, never
 * mocked) rather than in candidate-mapping.ts.
 */
export function candidateCurrentValues(candidate: ZvooveCandidateFull): CanonicalCurrentValues {
  return canonicalizeCurrent({
    birthDate: candidate.birthDate,
    birthPlace: candidate.birthPlace,
    email: candidate.email,
    iban: candidate.iban,
    workPermitDate: candidate.workPermitDate,
    birthCountryCode: candidate.birthCountryCode,
    citizenshipCountryCode: candidate.citizenshipCountryCode,
    salutation: candidate.salutation,
    gender: candidate.gender,
    maritalStatus: candidate.maritalStatus,
    address: candidate.address
      ? {
          phone1: candidate.address.phone1,
          zipCode: candidate.address.zipCode,
          cityName: candidate.address.cityName,
          countryCode: candidate.address.countryCode,
          streetAddress: candidate.address.streetAddress,
        }
      : null,
  });
}

/**
 * Canonicalized current values of every PP-owned employee field — shared
 * by the pre-write no-op comparison (above) and export-service.ts's
 * post-write verification read-back. No workPermitDate (not part of the
 * employee contract).
 */
export function employeeCurrentValues(employee: ZvooveEmployeeFull): CanonicalCurrentValues {
  return canonicalizeCurrent({
    birthDate: employee.birthDate,
    birthPlace: employee.birthPlace,
    email: employee.email,
    iban: employee.iban,
    birthCountryCode: employee.birthCountryCode,
    citizenshipCountryCode: employee.citizenshipCountryCode,
    salutation: employee.salutation,
    gender: employee.gender,
    maritalStatus: employee.maritalStatus,
    address: employee.address
      ? {
          phone1: employee.address.phone1,
          zipCode: employee.address.zipCode,
          cityName: employee.address.cityName,
          countryCode: employee.address.countryCode,
          streetAddress: employee.address.streetAddress,
        }
      : null,
  });
}

export type AddressRequestFields = {
  zipCode?: string;
  streetAddress?: string;
  cityName?: string;
  countryCode?: string;
  phone1?: string;
  phone2?: string;
  postalLicensePlate?: string;
};

type ExistingAddressForBuild = {
  zipCode?: string | null;
  streetAddress?: string | null;
  cityName?: string | null;
  countryCode?: string | null;
  phone1?: string | null;
  phone2?: string | null;
  postalLicensePlate?: string | null;
} | null | undefined;

/**
 * Builds the address to send on the PUT (Ticket T9.2, MUST-FIX 2) —
 * starts from whatever is preserved from the fresh GET's existing
 * address (caller is responsible for excluding response-only fields
 * like addressId/street/streetNumber before calling this), then
 * overlays each PP-owned field INDEPENDENTLY — never gated on whether
 * street/houseNumber happened to be complete. Returns `undefined` (omit
 * the address key entirely) only when there is neither an existing
 * address NOR any PP-owned value to set — never returns an empty
 * object, and never represents "no address" as `null`.
 */
export function buildAddressRequest(
  existing: ExistingAddressForBuild,
  overlay: CanonicalAddressTargets | undefined,
): AddressRequestFields | undefined {
  const base: AddressRequestFields = {};

  if (existing) {
    if (existing.zipCode != null) base.zipCode = existing.zipCode;
    if (existing.streetAddress != null) base.streetAddress = existing.streetAddress;
    if (existing.cityName != null) base.cityName = existing.cityName;
    if (existing.countryCode != null) base.countryCode = existing.countryCode;
    if (existing.phone1 != null) base.phone1 = existing.phone1;
    if (existing.phone2 != null) base.phone2 = existing.phone2;
    if (existing.postalLicensePlate != null) base.postalLicensePlate = existing.postalLicensePlate;
  }

  if (overlay) {
    if (overlay.phone1 !== undefined) base.phone1 = overlay.phone1;
    if (overlay.zipCode !== undefined) base.zipCode = overlay.zipCode;
    if (overlay.cityName !== undefined) base.cityName = overlay.cityName;
    if (overlay.countryCode !== undefined) base.countryCode = overlay.countryCode;
    if (overlay.streetAddress !== undefined) base.streetAddress = overlay.streetAddress;
  }

  return Object.keys(base).length > 0 ? base : undefined;
}

/**
 * True only if every PP-owned target that is actually present already
 * equals its canonicalized current counterpart. A target key that is
 * absent contributes no comparison at all (PP has nothing to say about
 * that field) — this must never be conflated with "target equals
 * undefined/empty," which would incorrectly treat "no opinion" as "must
 * be cleared."
 */
export function targetsAlreadyCurrent(targets: CanonicalTargets, current: CanonicalCurrentValues): boolean {
  if (targets.birthDate !== undefined && targets.birthDate !== current.birthDate) return false;
  if (targets.birthPlace !== undefined && targets.birthPlace !== current.birthPlace) return false;
  if (targets.email !== undefined && targets.email !== current.email) return false;
  if (targets.iban !== undefined && targets.iban !== current.iban) return false;
  if (targets.workPermitDate !== undefined && targets.workPermitDate !== current.workPermitDate) return false;
  if (targets.birthCountryCode !== undefined && targets.birthCountryCode !== current.birthCountryCode) return false;
  if (targets.citizenshipCountryCode !== undefined && targets.citizenshipCountryCode !== current.citizenshipCountryCode)
    return false;
  if (targets.salutation !== undefined && targets.salutation !== current.salutation) return false;
  if (targets.gender !== undefined && targets.gender !== current.gender) return false;
  if (targets.maritalStatus !== undefined && targets.maritalStatus !== current.maritalStatus) return false;

  if (targets.address) {
    const currentAddress = current.address ?? {};
    if (targets.address.phone1 !== undefined && targets.address.phone1 !== currentAddress.phone1) return false;
    if (targets.address.zipCode !== undefined && targets.address.zipCode !== currentAddress.zipCode) return false;
    if (targets.address.cityName !== undefined && targets.address.cityName !== currentAddress.cityName) return false;
    if (targets.address.countryCode !== undefined && targets.address.countryCode !== currentAddress.countryCode)
      return false;
    if (targets.address.streetAddress !== undefined && targets.address.streetAddress !== currentAddress.streetAddress)
      return false;
  }

  return true;
}
