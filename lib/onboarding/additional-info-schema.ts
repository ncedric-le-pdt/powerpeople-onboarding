import { z } from "zod";
import { optionalFromSet, requiredText } from "@/lib/onboarding/form-validators";
import {
  INSURANCE_TYPE_VALUES,
  INSURANCE_STATUS_VALUES,
  YES_NO_VALUES,
} from "@/lib/onboarding/additional-info-options";

const MAX_PROVIDER_NAME_LENGTH = 150;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Same deterministic, UTC-based calendar-validity check already
// established in personal-data-schema.ts/employment-schema.ts,
// duplicated locally rather than imported (neither is exported from a
// shared module, and extracting one is out of this ticket's scope). No
// past/future constraint is applied here — see the field comment below
// for why.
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

const PERMIT_REQUIRED_MESSAGE_RESIDENCE =
  "Bitte geben Sie an, ob Sie einen Aufenthaltstitel besitzen.";
const PERMIT_REQUIRED_MESSAGE_WORK =
  "Bitte geben Sie an, ob Sie eine Arbeitserlaubnis besitzen.";

// Deliberately a flat all-string shape shared by both schema variants
// below — hasResidencePermit/hasWorkPermit stay "yes"/"no"/"" strings
// by design in both variants (converted to real booleans only at the
// payload boundary), and their *validation* differs only in whether an
// empty string is accepted, which doesn't change the inferred type.
export type AdditionalInfoFormValues = {
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  hasResidencePermit: string;
  hasWorkPermit: string;
  permitValidUntil: string;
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
  // EU: not applicant-controlled at all. The field still exists in the
  // schema/type (react-hook-form needs a stable shape) but accepts any
  // string without validation — it's never rendered, so its value is
  // always "", and toAdditionalInfoPayload forces it to null
  // regardless of what's here. Non-EU: the same required-yes/no
  // validation this project already uses everywhere else (optionalFromSet
  // + a non-empty refine), matching employment-schema.ts's
  // currentStatus/additional-info-schema.ts's own prior isEuCitizen
  // field before this ticket.
  const permitFieldSchema = (message: string) => {
    if (isEuCitizen) {
      return z.string();
    }
    return optionalFromSet(YES_NO_VALUES, message).refine((value) => value !== "", message);
  };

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

    hasResidencePermit: permitFieldSchema(PERMIT_REQUIRED_MESSAGE_RESIDENCE),
    hasWorkPermit: permitFieldSchema(PERMIT_REQUIRED_MESSAGE_WORK),

    // Optional regardless of EU status — even for a non-EU applicant,
    // the schema has no way to distinguish a permanent ("unbefristet")
    // permit from a simply missing expiry date, so forcing a date here
    // would incorrectly block valid permanent-permit cases. Never
    // rendered/editable for an EU applicant (same as the permit
    // booleans above), so its value is always "" in that case — no
    // conditional needed here since an empty value is always valid
    // either way.
    permitValidUntil: z
      .string()
      .trim()
      .refine(
        (value) => value === "" || isValidCalendarDate(value),
        "Bitte geben Sie ein gültiges Ablaufdatum ein.",
      ),
  });
}

export type AdditionalInfoPayload = {
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  hasResidencePermit: boolean | null;
  hasWorkPermit: boolean | null;
  permitValidUntil: string | null;
};

// Converts the already-validated, already-trimmed form values to the
// payload's shape at the client/server boundary. isEuCitizen is passed
// in explicitly (the same server-derived value the schema factory
// used) rather than re-read from the values themselves — it was never
// part of the form's own fields. For an EU applicant, all three permit
// fields are force-converted to null here regardless of whatever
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
      hasResidencePermit: null,
      hasWorkPermit: null,
      permitValidUntil: null,
    };
  }

  return {
    insuranceType: values.insuranceType,
    insuranceStatus: values.insuranceStatus,
    providerName: values.providerName,
    hasResidencePermit: values.hasResidencePermit === "yes",
    hasWorkPermit: values.hasWorkPermit === "yes",
    permitValidUntil: values.permitValidUntil === "" ? null : values.permitValidUntil,
  };
}
