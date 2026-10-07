import { z } from "zod";
import { optionalText, optionalFromSet } from "@/lib/onboarding/form-validators";
import {
  CURRENT_EMPLOYMENT_TYPE_VALUES,
  CURRENT_STATUS_VALUES,
  EMPLOYER_STATUSES,
  HAS_SECONDARY_EMPLOYMENT_VALUES,
  SECONDARY_EMPLOYMENT_TYPE_VALUES,
  YES_NO_VALUES,
} from "@/lib/onboarding/employment-options";
import { priorAgencyWindowStart } from "@/lib/utils/berlin-date";

const MAX_OTHER_CURRENT_STATUS_LENGTH = 100;
const MAX_SECONDARY_EMPLOYMENT_OTHER_LENGTH = 100;
const MAX_APPRENTICESHIP_COMPANY_NAME_LENGTH = 100;
const MAX_SECONDARY_EMPLOYER_NAME_LENGTH = 100;
// Same 100-character limit the T1 CHECK constraints / update_employment_v2
// enforce for the employer and agency text fields.
const MAX_EMPLOYMENT_TEXT_LENGTH = 100;
const MIN_SHORT_TERM_DAYS = 1;
const MAX_SHORT_TERM_DAYS = 366;
const SHORT_TERM_DAYS_PATTERN = /^\d+$/;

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

/** "YYYY-MM-DD" -> "DD.MM.YYYY" by plain string splitting (no Date, no timezone). */
export function formatIsoDateGerman(value: string): string {
  const [year, month, day] = value.split("-");
  return `${day}.${month}.${year}`;
}

/**
 * The Europe/Berlin calendar facts the T2 rules depend on. Always computed
 * on the server (the page for rendering, the Server Action independently
 * and freshly for the save) and never taken from the browser's clock —
 * see lib/utils/berlin-date.ts. update_employment_v2 re-checks everything
 * against the database's own Berlin date and stays the final authority.
 */
export type EmploymentDateContext = {
  /** Berlin today, YYYY-MM-DD. */
  today: string;
  /** Berlin calendar year the Kurzfristige-Beschäftigung question is asked for. */
  year: number;
};

export function priorAgencyWindowMessage(windowStart: string): string {
  return `Der maßgebliche Zeitraum der letzten 18 Monate beginnt am ${formatIsoDateGerman(windowStart)}. Der angegebene Zeitraum liegt davor – bitte aktualisieren Sie Ihre Angabe.`;
}

export function shortTermAnswerRequiredMessage(year: number): string {
  return `Bitte geben Sie an, ob Sie im Jahr ${year} bereits kurzfristig beschäftigt waren.`;
}

/**
 * Builds the Employment step schema for one Berlin "today"/year. A factory
 * rather than a module-level constant because the T2 rules (bis <= today,
 * the rolling 18-month window, the question's calendar year) depend on the
 * date, and that date must come from the server, not from module load time
 * or the browser.
 */
export function createEmploymentSchema(context: EmploymentDateContext) {
  const windowStart = priorAgencyWindowStart(context.today);

  return z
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

      // Employer / training company of the existing employment. Optional
      // at the per-field level — required only while hasSecondaryEmployment
      // is "yes" AND a type is selected (see the superRefine below).
      // Separate from currentEmployerName/apprenticeshipCompanyName.
      secondaryEmployerName: optionalText(MAX_SECONDARY_EMPLOYER_NAME_LENGTH),

      // Optional at the per-field level — required only when
      // currentStatus is "apprentice" (see the superRefine below).
      apprenticeshipCompanyName: optionalText(MAX_APPRENTICESHIP_COMPANY_NAME_LENGTH),

      // T2 — required only for employed (Hauptbeschäftigung) and
      // working_student (see the superRefine below).
      currentEmployerName: optionalText(MAX_EMPLOYMENT_TEXT_LENGTH),

      // T2 — Beschäftigungsumfang, required only for employed.
      currentEmploymentType: optionalFromSet(
        CURRENT_EMPLOYMENT_TYPE_VALUES,
        "Bitte wählen Sie den Beschäftigungsumfang aus.",
      ),

      // T2 — Vorbeschäftigung über ein Personaldienstleistungsunternehmen,
      // required explicit yes/no for every applicant.
      hadTempAgencyEmployment18m: optionalFromSet(
        YES_NO_VALUES,
        "Bitte geben Sie an, ob Sie in den letzten 18 Monaten über ein Personaldienstleistungsunternehmen beschäftigt waren.",
      ).refine(
        (value) => value !== "",
        "Bitte geben Sie an, ob Sie in den letzten 18 Monaten über ein Personaldienstleistungsunternehmen beschäftigt waren.",
      ),
      priorAgencyEmployerName: optionalText(MAX_EMPLOYMENT_TEXT_LENGTH),
      priorAgencyFrom: z.string().trim(),
      priorAgencyTo: z.string().trim(),
      priorAgencyClientName: optionalText(MAX_EMPLOYMENT_TEXT_LENGTH),

      // T2 — Kurzfristige Beschäftigung im Jahr {context.year}, required
      // explicit yes/no for every applicant.
      hadShortTermEmploymentThisYear: optionalFromSet(
        YES_NO_VALUES,
        shortTermAnswerRequiredMessage(context.year),
      ).refine((value) => value !== "", shortTermAnswerRequiredMessage(context.year)),
      shortTermEmploymentDays: z.string().trim(),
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

      if (
        values.hasSecondaryEmployment === "yes" &&
        values.secondaryEmploymentType !== "" &&
        values.secondaryEmployerName === ""
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte geben Sie den Namen des Arbeitgebers bzw. Ausbildungsbetriebs ein.",
          path: ["secondaryEmployerName"],
        });
      }

      if (values.secondaryEmploymentType === "other" && values.secondaryEmploymentOther === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte beschreiben Sie die Art der bestehenden Beschäftigung.",
          path: ["secondaryEmploymentOther"],
        });
      }

      // T2 — Hauptbeschäftigung: employer + Beschäftigungsumfang.
      // Werkstudent: employer only (no type, no enrollment document).
      if (EMPLOYER_STATUSES.has(values.currentStatus) && values.currentEmployerName === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte geben Sie den Namen Ihres Arbeitgebers ein.",
          path: ["currentEmployerName"],
        });
      }

      if (values.currentStatus === "employed" && values.currentEmploymentType === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte wählen Sie den Beschäftigungsumfang aus.",
          path: ["currentEmploymentType"],
        });
      }

      // T2 — Vorbeschäftigung details (Ja only). Mirrors
      // update_employment_v2: von <= bis, bis <= Berlin today, and the
      // period must overlap the rolling 18-month window (bis >= window
      // start; together with von <= bis that is exactly "overlaps").
      if (values.hadTempAgencyEmployment18m === "yes") {
        if (values.priorAgencyEmployerName === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie den Namen des Personaldienstleistungsunternehmens ein.",
            path: ["priorAgencyEmployerName"],
          });
        }
        if (values.priorAgencyClientName === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie den Kunden bzw. Einsatzbetrieb ein.",
            path: ["priorAgencyClientName"],
          });
        }

        const fromValid = values.priorAgencyFrom !== "" && isValidCalendarDate(values.priorAgencyFrom);
        const toValid = values.priorAgencyTo !== "" && isValidCalendarDate(values.priorAgencyTo);

        if (values.priorAgencyFrom === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie an, seit wann Sie dort beschäftigt waren.",
            path: ["priorAgencyFrom"],
          });
        } else if (!fromValid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie ein gültiges Datum ein.",
            path: ["priorAgencyFrom"],
          });
        }

        if (values.priorAgencyTo === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie an, bis wann Sie dort beschäftigt waren.",
            path: ["priorAgencyTo"],
          });
        } else if (!toValid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie ein gültiges Datum ein.",
            path: ["priorAgencyTo"],
          });
        } else if (values.priorAgencyTo > context.today) {
          // ISO YYYY-MM-DD strings compare correctly as plain strings.
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Das Enddatum darf nicht in der Zukunft liegen.",
            path: ["priorAgencyTo"],
          });
        } else if (values.priorAgencyTo < windowStart) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: priorAgencyWindowMessage(windowStart),
            path: ["priorAgencyTo"],
          });
        }

        if (fromValid && toValid && values.priorAgencyFrom > values.priorAgencyTo) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Das Beginndatum darf nicht nach dem Enddatum liegen.",
            path: ["priorAgencyFrom"],
          });
        }
      }

      // T2 — Kurzfristige Beschäftigung: Ja requires 1..366 whole days.
      if (values.hadShortTermEmploymentThisYear === "yes") {
        if (values.shortTermEmploymentDays === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Bitte geben Sie die Anzahl der Tage ein.",
            path: ["shortTermEmploymentDays"],
          });
        } else if (
          !SHORT_TERM_DAYS_PATTERN.test(values.shortTermEmploymentDays) ||
          Number(values.shortTermEmploymentDays) < MIN_SHORT_TERM_DAYS ||
          Number(values.shortTermEmploymentDays) > MAX_SHORT_TERM_DAYS
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Bitte geben Sie eine ganze Zahl zwischen ${MIN_SHORT_TERM_DAYS} und ${MAX_SHORT_TERM_DAYS} ein.`,
            path: ["shortTermEmploymentDays"],
          });
        }
      }
    });
}

// Deliberately a flat object of plain strings — matches what the HTML
// form fields actually produce once react-hook-form's zodResolver
// applies the schema's transforms on submit, so it can be used
// directly as both the useForm<> generic and the validated onSubmit
// payload, with no schema-transform/generic gymnastics. Same pattern
// as PersonalDataFormValues/AddressFormValues/BankDetailsFormValues.
// hasSecondaryEmployment stays a "yes"/"no"/"" string by design — only
// toEmploymentPayload converts it to a real boolean.
export type EmploymentFormValues = z.infer<ReturnType<typeof createEmploymentSchema>>;

// Deliberately excludes preferredEmploymentType/weeklyHours/
// employmentPriority (Ticket 5.11.3 removes them from the active form
// and RPC entirely) — their existing database values are preserved by
// simply never being touched by update_employment_v2, not by
// round-tripping them through this payload.
export type EmploymentPayload = {
  currentStatus: string;
  otherCurrentStatus: string | null;
  desiredStartDate: string | null;
  hasSecondaryEmployment: boolean;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  secondaryEmployerName: string | null;
  apprenticeshipCompanyName: string | null;
  // T2 (update_employment_v2)
  currentEmployerName: string | null;
  currentEmploymentType: string | null;
  hadTempAgencyEmployment18m: boolean;
  priorAgencyEmployerName: string | null;
  priorAgencyFrom: string | null;
  priorAgencyTo: string | null;
  priorAgencyClientName: string | null;
  hadShortTermEmploymentThisYear: boolean;
  shortTermEmploymentDays: number | null;
  shortTermEmploymentYear: number;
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
// employment-form.tsx/additional-info-schema.ts). update_employment_v2
// re-derives and clears the same fields server-side too, independently
// of what this function sends.
//
// shortTermEmploymentYear is the calendar year the Kurzfristige-
// Beschäftigung question was asked for (the Server Action verifies it is
// still the current Berlin year before calling this) — stored for both
// Ja and Nein, so an answer never silently changes meaning at New Year.
export function toEmploymentPayload(
  values: EmploymentFormValues,
  shortTermEmploymentYear: number,
): EmploymentPayload {
  const hasSecondaryEmployment = values.hasSecondaryEmployment === "yes";
  const secondaryEmploymentType =
    hasSecondaryEmployment && values.secondaryEmploymentType !== ""
      ? values.secondaryEmploymentType
      : null;
  const hadTempAgencyEmployment18m = values.hadTempAgencyEmployment18m === "yes";
  const hadShortTermEmploymentThisYear = values.hadShortTermEmploymentThisYear === "yes";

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
    // Only while a typed Nebenbeschäftigung is answered; a stale value left
    // in form state after switching to "no" is never sent.
    secondaryEmployerName:
      secondaryEmploymentType !== null && values.secondaryEmployerName !== ""
        ? values.secondaryEmployerName
        : null,
    apprenticeshipCompanyName:
      values.currentStatus === "apprentice" && values.apprenticeshipCompanyName !== ""
        ? values.apprenticeshipCompanyName
        : null,
    currentEmployerName:
      EMPLOYER_STATUSES.has(values.currentStatus) && values.currentEmployerName !== ""
        ? values.currentEmployerName
        : null,
    currentEmploymentType:
      values.currentStatus === "employed" && values.currentEmploymentType !== ""
        ? values.currentEmploymentType
        : null,
    hadTempAgencyEmployment18m,
    priorAgencyEmployerName:
      hadTempAgencyEmployment18m && values.priorAgencyEmployerName !== ""
        ? values.priorAgencyEmployerName
        : null,
    priorAgencyFrom:
      hadTempAgencyEmployment18m && values.priorAgencyFrom !== "" ? values.priorAgencyFrom : null,
    priorAgencyTo:
      hadTempAgencyEmployment18m && values.priorAgencyTo !== "" ? values.priorAgencyTo : null,
    priorAgencyClientName:
      hadTempAgencyEmployment18m && values.priorAgencyClientName !== ""
        ? values.priorAgencyClientName
        : null,
    hadShortTermEmploymentThisYear,
    shortTermEmploymentDays:
      hadShortTermEmploymentThisYear && values.shortTermEmploymentDays !== ""
        ? Number(values.shortTermEmploymentDays)
        : null,
    shortTermEmploymentYear,
  };
}
