import { z } from "zod";
import { optionalText, optionalFromSet } from "@/lib/onboarding/form-validators";
import {
  CURRENT_STATUS_VALUES,
  HAS_SECONDARY_EMPLOYMENT_VALUES,
  SECONDARY_EMPLOYMENT_TYPE_VALUES,
} from "@/lib/onboarding/employment-options";

const MAX_OTHER_CURRENT_STATUS_LENGTH = 100;
const MAX_SECONDARY_EMPLOYMENT_OTHER_LENGTH = 100;
const MAX_APPRENTICESHIP_COMPANY_NAME_LENGTH = 100;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Same deterministic, UTC-based calendar-validity check already
// established in personal-data-schema.ts, duplicated locally rather
// than imported (that function isn't exported, and extracting it to a
// shared module is out of this ticket's scope) — see the final report
// for this known, small duplication.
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

// Mirror image of personal-data-schema.ts's isNotFutureDate: desired
// start date must be today or later, never in the past. Still applied
// when a date is supplied (Ticket 5.11.3 makes the field optional, not
// the business rule that an existing supplied date can't be in the
// past — that rule predates this ticket and nothing here removes it).
function isTodayOrFutureDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number);
  const asUtc = Date.UTC(year, month - 1, day);
  const now = new Date();
  const todayUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return asUtc >= todayUtc;
}

export const employmentSchema = z
  .object({
    currentStatus: optionalFromSet(
      CURRENT_STATUS_VALUES,
      "Bitte wählen Sie Ihren aktuellen Status aus.",
    ).refine((value) => value !== "", "Bitte wählen Sie Ihren aktuellen Status aus."),

    // Optional at the per-field level — emptiness is only invalid
    // conditionally (see the superRefine below), not unconditionally.
    otherCurrentStatus: optionalText(MAX_OTHER_CURRENT_STATUS_LENGTH),

    // Optional (Ticket 5.11.3): empty is always valid; only a
    // *supplied* value must be a real, non-past calendar date.
    desiredStartDate: z
      .string()
      .trim()
      .refine(
        (value) => value === "" || isValidCalendarDate(value),
        "Bitte geben Sie ein gültiges Datum ein.",
      )
      .refine(
        (value) => value === "" || isTodayOrFutureDate(value),
        "Der Eintrittstermin darf nicht in der Vergangenheit liegen.",
      ),

    // Required explicit yes/no, no default — same "yes"/"no" form-safe
    // string strategy as additional-info-schema.ts's isEuCitizen, with
    // an unconditional (not superRefine-gated) non-empty requirement
    // since every applicant must answer this question.
    hasSecondaryEmployment: optionalFromSet(
      HAS_SECONDARY_EMPLOYMENT_VALUES,
      "Bitte geben Sie an, ob Sie bereits beschäftigt sind oder eine weitere Nebenbeschäftigung ausüben.",
    ).refine(
      (value) => value !== "",
      "Bitte geben Sie an, ob Sie bereits beschäftigt sind oder eine weitere Nebenbeschäftigung ausüben.",
    ),

    // Optional at the per-field level — required only when
    // hasSecondaryEmployment is "yes" (see the superRefine below).
    secondaryEmploymentType: optionalFromSet(
      SECONDARY_EMPLOYMENT_TYPE_VALUES,
      "Bitte wählen Sie die Art der bestehenden Beschäftigung aus.",
    ),

    // Optional at the per-field level — required only when
    // secondaryEmploymentType is "other" (see the superRefine below).
    secondaryEmploymentOther: optionalText(MAX_SECONDARY_EMPLOYMENT_OTHER_LENGTH),

    // Optional at the per-field level — required only when
    // currentStatus is "apprentice" (see the superRefine below).
    apprenticeshipCompanyName: optionalText(MAX_APPRENTICESHIP_COMPANY_NAME_LENGTH),
  })
  // Cross-field rules: none of these can be expressed as a per-field
  // rule (a field's own schema can't see its siblings), so they're all
  // enforced here instead — never in React, never relied on from SQL
  // alone (the recreated update_employment RPC also re-derives/clears
  // these server-side as defense in depth, but the Zod layer is what
  // produces the applicant-facing error message).
  .superRefine((values, ctx) => {
    if (values.currentStatus === "other" && values.otherCurrentStatus === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Bitte beschreiben Sie Ihren aktuellen Status.",
        path: ["otherCurrentStatus"],
      });
    }

    if (values.currentStatus === "apprentice" && values.apprenticeshipCompanyName === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Bitte geben Sie den Namen des Ausbildungsbetriebs ein.",
        path: ["apprenticeshipCompanyName"],
      });
    }

    if (values.hasSecondaryEmployment === "yes" && values.secondaryEmploymentType === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Bitte wählen Sie die Art der bestehenden Beschäftigung aus.",
        path: ["secondaryEmploymentType"],
      });
    }

    if (values.secondaryEmploymentType === "other" && values.secondaryEmploymentOther === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Bitte beschreiben Sie die Art der bestehenden Beschäftigung.",
        path: ["secondaryEmploymentOther"],
      });
    }
  });

// Deliberately a flat object of plain strings — matches what the HTML
// form fields actually produce once react-hook-form's zodResolver
// applies the schema's transforms on submit, so it can be used
// directly as both the useForm<> generic and the validated onSubmit
// payload, with no schema-transform/generic gymnastics. Same pattern
// as PersonalDataFormValues/AddressFormValues/BankDetailsFormValues.
// hasSecondaryEmployment stays a "yes"/"no"/"" string by design — only
// toEmploymentPayload converts it to a real boolean.
export type EmploymentFormValues = z.infer<typeof employmentSchema>;

// Deliberately excludes preferredEmploymentType/weeklyHours/
// employmentPriority (Ticket 5.11.3 removes them from the active form
// and RPC entirely) — their existing database values are preserved by
// simply never being touched by update_employment's new signature, not
// by round-tripping them through this payload.
export type EmploymentPayload = {
  currentStatus: string;
  otherCurrentStatus: string | null;
  desiredStartDate: string | null;
  hasSecondaryEmployment: boolean;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  apprenticeshipCompanyName: string | null;
};

// Converts already-validated form strings to the payload's shape at the
// client/server boundary — kept separate from the Zod schema itself so
// the schema's validated shape stays a plain, simple all-string object.
// Every hidden/non-applicable field is force-converted to null here,
// even if a stale non-empty value somehow remains in form state (e.g.
// the applicant picked "apprentice", typed a company name, then
// switched to "employed" — react-hook-form keeps a field's value in
// form state after its input unmounts, exactly like
// otherCurrentStatus/permit fields already handle in
// employment-form.tsx/additional-info-schema.ts). The recreated
// update_employment RPC re-derives and clears the same fields
// server-side too, independently of what this function sends.
export function toEmploymentPayload(
  values: EmploymentFormValues,
): EmploymentPayload {
  const hasSecondaryEmployment = values.hasSecondaryEmployment === "yes";
  const secondaryEmploymentType =
    hasSecondaryEmployment && values.secondaryEmploymentType !== ""
      ? values.secondaryEmploymentType
      : null;

  return {
    currentStatus: values.currentStatus,
    otherCurrentStatus:
      values.currentStatus === "other" && values.otherCurrentStatus !== ""
        ? values.otherCurrentStatus
        : null,
    desiredStartDate: values.desiredStartDate === "" ? null : values.desiredStartDate,
    hasSecondaryEmployment,
    secondaryEmploymentType,
    secondaryEmploymentOther:
      secondaryEmploymentType === "other" && values.secondaryEmploymentOther !== ""
        ? values.secondaryEmploymentOther
        : null,
    apprenticeshipCompanyName:
      values.currentStatus === "apprentice" && values.apprenticeshipCompanyName !== ""
        ? values.apprenticeshipCompanyName
        : null,
  };
}
