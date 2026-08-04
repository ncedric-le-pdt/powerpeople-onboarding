import { z } from "zod";
import { optionalText, optionalFromSet } from "@/lib/onboarding/form-validators";
import {
  CURRENT_STATUS_VALUES,
  EMPLOYMENT_TYPE_VALUES,
  EMPLOYMENT_PRIORITY_VALUES,
} from "@/lib/onboarding/employment-options";

const MAX_OTHER_CURRENT_STATUS_LENGTH = 100;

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
// start date must be today or later, never in the past.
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

// Accepts an optional single decimal digit only — "20", "37.5" match;
// "37.55" (two decimal digits) and anything with trailing non-numeric
// characters ("37abc") do not. No leading sign is permitted, so
// negative values are rejected by the pattern itself.
const WEEKLY_HOURS_PATTERN = /^\d+(\.\d)?$/;
const MIN_WEEKLY_HOURS = 1;
const MAX_WEEKLY_HOURS = 80;

// Trims and normalizes a comma decimal separator to a dot — "37,5" and
// "37.5" both become "37.5" — before the pattern/range checks run.
function normalizeWeeklyHours(value: string): string {
  return value.trim().replace(",", ".");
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

    preferredEmploymentType: optionalFromSet(
      EMPLOYMENT_TYPE_VALUES,
      "Bitte wählen Sie die gewünschte Beschäftigungsart aus.",
    ).refine(
      (value) => value !== "",
      "Bitte wählen Sie die gewünschte Beschäftigungsart aus.",
    ),

    desiredStartDate: z
      .string()
      .min(1, "Bitte geben Sie den frühestmöglichen Eintrittstermin ein.")
      .refine(isValidCalendarDate, "Bitte geben Sie ein gültiges Datum ein.")
      .refine(
        isTodayOrFutureDate,
        "Der Eintrittstermin darf nicht in der Vergangenheit liegen.",
      ),

    // Normalize first (trim, comma → dot), then validate the
    // normalized form — same normalize-then-validate approach as
    // iban/taxId in bank-details-schema.ts. The type stays string
    // throughout (no numeric transform here); toEmploymentPayload is
    // responsible for the string → number conversion.
    weeklyHours: z
      .string()
      .transform((value) => normalizeWeeklyHours(value))
      .refine((normalized) => normalized.length > 0, {
        message: "Bitte geben Sie die gewünschte Wochenarbeitszeit ein.",
      })
      .refine((normalized) => WEEKLY_HOURS_PATTERN.test(normalized), {
        message: "Bitte geben Sie eine gültige Wochenarbeitszeit ein.",
      })
      .refine(
        (normalized) => {
          const parsed = Number(normalized);
          return parsed >= MIN_WEEKLY_HOURS && parsed <= MAX_WEEKLY_HOURS;
        },
        {
          message: "Bitte geben Sie eine Wochenarbeitszeit zwischen 1 und 80 Stunden ein.",
        },
      ),

    employmentPriority: optionalFromSet(
      EMPLOYMENT_PRIORITY_VALUES,
      "Bitte wählen Sie Haupt- oder Nebenbeschäftigung aus.",
    ).refine(
      (value) => value !== "",
      "Bitte wählen Sie Haupt- oder Nebenbeschäftigung aus.",
    ),
  })
  // Cross-field rule: otherCurrentStatus is only required when
  // currentStatus is "other". This can't be expressed as a per-field
  // rule (a field's own schema can't see its siblings), so it's
  // enforced here instead — never in React, never in SQL.
  .superRefine((values, ctx) => {
    if (values.currentStatus === "other" && values.otherCurrentStatus === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Bitte beschreiben Sie Ihren aktuellen Status.",
        path: ["otherCurrentStatus"],
      });
    }
  });

// Deliberately a flat object of plain strings — matches what the HTML
// form fields actually produce once react-hook-form's zodResolver
// applies the schema's transforms on submit, so it can be used
// directly as both the useForm<> generic and the validated onSubmit
// payload, with no schema-transform/generic gymnastics. Same pattern
// as PersonalDataFormValues/AddressFormValues/BankDetailsFormValues.
// weeklyHours stays a string here by design (see the schema comment
// above) — only toEmploymentPayload converts it to a number.
export type EmploymentFormValues = z.infer<typeof employmentSchema>;

export type EmploymentPayload = {
  currentStatus: string;
  otherCurrentStatus: string | null;
  preferredEmploymentType: string;
  desiredStartDate: string;
  weeklyHours: number;
  employmentPriority: string;
  // Optional (not just nullable): no UI or Zod validation produces these
  // yet (Ticket 5.11.2 is database/service foundation only), so
  // toEmploymentPayload's existing return value — which omits them
  // entirely — must keep satisfying this type unchanged. A later ticket
  // that adds the form fields will populate them for real.
  hasSecondaryEmployment?: boolean | null;
  secondaryEmploymentType?: string | null;
  secondaryEmploymentOther?: string | null;
  apprenticeshipCompanyName?: string | null;
};

// Converts the one optional field's empty string to null, and the
// already-normalized weeklyHours string to a number, at the
// client/server boundary — kept separate from the Zod schema itself so
// the schema's validated shape stays a plain, simple all-string
// object. Relies entirely on already-validated values; performs no
// additional validation, normalization, or database access.
export function toEmploymentPayload(
  values: EmploymentFormValues,
): EmploymentPayload {
  return {
    currentStatus: values.currentStatus,
    otherCurrentStatus:
      values.otherCurrentStatus === "" ? null : values.otherCurrentStatus,
    preferredEmploymentType: values.preferredEmploymentType,
    desiredStartDate: values.desiredStartDate,
    weeklyHours: Number(values.weeklyHours),
    employmentPriority: values.employmentPriority,
  };
}
