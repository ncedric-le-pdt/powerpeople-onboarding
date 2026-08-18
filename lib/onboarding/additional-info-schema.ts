import { z } from "zod";
import { optionalFromSet, requiredText } from "@/lib/onboarding/form-validators";
import { INSURANCE_TYPE_VALUES, INSURANCE_STATUS_VALUES } from "@/lib/onboarding/additional-info-options";

const MAX_PROVIDER_NAME_LENGTH = 150;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Same deterministic, UTC-based calendar-validity check already
// established in personal-data-schema.ts/employment-schema.ts,
// duplicated locally rather than imported (neither is exported from a
// shared module, and extracting one is out of this ticket's scope). No
// past/future constraint is applied here — a permit's expiry date is
// legitimately allowed to be in the past (an expired permit is still
// worth recording) or the future.
function isValidCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

// Residence/work permit are no longer yes/no questions (UX refinement
// ticket) — the applicant sees "Aufenthaltstitel/Arbeitserlaubnis
// gültig bis [Datum]" directly, each paired with its own inline
// document upload (components/onboarding/document-upload-row.tsx,
// reused unmodified, exactly like the school/university certificate
// pattern from Ticket 5.11.4). Both dates stay optional regardless of
// EU status — the schema has no way to distinguish a permanent
// ("unbefristet") permit from a simply missing date, and the uploads
// themselves are non-blocking either way (is_required = false in the
// seeded document catalog).
const optionalDateField = (message: string) =>
  z
    .string()
    .trim()
    .refine((value) => value === "" || isValidCalendarDate(value), message);

export type AdditionalInfoFormValues = {
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  residencePermitValidUntil: string;
  workPermitValidUntil: string;
};

// Schema factory (Ticket 5.11.6B): EU citizenship is no longer a form
// field the applicant answers — it's derived server-side from
// nationality (see lib/data/eu-countries.ts and the
// derive_is_eu_citizen_from_nationality migration) and loaded from the
// database before this schema is ever built. isEuCitizen is therefore a
// parameter to this factory, never a field inside the returned schema,
// and the caller must already have resolved it server-side — the
// browser can never supply the value that configures which variant of
// this schema gets used.
//
// isEuCitizen is intentionally typed as plain `boolean`, not
// `boolean | null`: the null ("not yet determinable") case is handled
// entirely upstream — AdditionalInfoForm never renders a form for it,
// and the Server Action rejects generically before ever reaching this
// factory (see additional-info/actions.ts) — so this factory itself
// never needs a third branch.
export function createAdditionalInfoSchema(isEuCitizen: boolean) {
  // EU: not applicant-controlled at all. The fields still exist in the
  // schema/type (react-hook-form needs a stable shape) but accept any
  // string without validation — they're never rendered, so their value
  // is always "", and toAdditionalInfoPayload forces both to null
  // regardless of what's here. Non-EU: real calendar-date validation
  // (still optional — see the field comment above optionalDateField).
  const permitDateField = (message: string) => (isEuCitizen ? z.string() : optionalDateField(message));

  return z.object({
    insuranceType: optionalFromSet(
      INSURANCE_TYPE_VALUES,
      "Bitte wählen Sie Ihre Versicherungsart aus.",
    ).refine((value) => value !== "", "Bitte wählen Sie Ihre Versicherungsart aus."),

    insuranceStatus: optionalFromSet(
      INSURANCE_STATUS_VALUES,
      "Bitte wählen Sie Ihren Versicherungsstatus aus.",
    ).refine((value) => value !== "", "Bitte wählen Sie Ihren Versicherungsstatus aus."),

    // Required whenever insurance exists — unconditional, exactly like
    // the old healthInsuranceProviderName field it replaced in Ticket
    // 5.11.6A.
    providerName: requiredText(
      MAX_PROVIDER_NAME_LENGTH,
      "Bitte geben Sie den Namen Ihrer Krankenkasse ein.",
    ),

    residencePermitValidUntil: permitDateField("Bitte geben Sie ein gültiges Datum ein."),
    workPermitValidUntil: permitDateField("Bitte geben Sie ein gültiges Datum ein."),
  });
}

export type AdditionalInfoPayload = {
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  residencePermitValidUntil: string | null;
  workPermitValidUntil: string | null;
};

// Converts the already-validated, already-trimmed form values to the
// payload's shape at the client/server boundary. isEuCitizen is passed
// in explicitly (the same server-derived value the schema factory
// used) rather than re-read from the values themselves — it was never
// part of the form's own fields. For an EU applicant, both permit dates
// are force-converted to null here regardless of whatever
// (always-empty, always-unvalidated) string might be sitting in form
// state, exactly matching update_additional_info's own defense-in-depth
// clearing on the database side.
export function toAdditionalInfoPayload(
  values: AdditionalInfoFormValues,
  isEuCitizen: boolean,
): AdditionalInfoPayload {
  if (isEuCitizen) {
    return {
      insuranceType: values.insuranceType,
      insuranceStatus: values.insuranceStatus,
      providerName: values.providerName,
      residencePermitValidUntil: null,
      workPermitValidUntil: null,
    };
  }

  return {
    insuranceType: values.insuranceType,
    insuranceStatus: values.insuranceStatus,
    providerName: values.providerName,
    residencePermitValidUntil: values.residencePermitValidUntil === "" ? null : values.residencePermitValidUntil,
    workPermitValidUntil: values.workPermitValidUntil === "" ? null : values.workPermitValidUntil,
  };
}
