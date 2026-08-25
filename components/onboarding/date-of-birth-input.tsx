"use client";

import { useId, useState, type ChangeEvent } from "react";
import { clsx } from "clsx";

// Segmented day/month/year date-of-birth entry — replaces the native
// <input type="date"> this field used to be. Two independent, inherent
// problems with the native control drove this: (1) some browsers reset
// the whole field on an intermediate invalid keystroke state while
// typing a year like "2008" digit by digit, destroying everything
// already entered; (2) the native calendar's only navigation is
// previous/next *month*, so reaching a birth year like 1985 from today
// can take hundreds of clicks. Three independent fields sidestep both:
// each segment keeps its own value regardless of what the others are
// doing, and a year is reached by typing it — no year-picker UI needed
// at all. No new dependency; day/month are native <select>s (bounded,
// always-fast choice lists) and year is a plain number input.
//
// Deliberately does not restrict the day list to the selected month's
// actual length (no Feb-only-28/29 recompute) — every combination
// combines into a plain "YYYY-MM-DD" string and the existing Zod
// calendar-validity check (personal-data-schema.ts's
// isValidCalendarDate) already rejects an impossible date like
// 2008-02-30 with a clear message. That's a better trade than
// dynamically changing what options the day <select> offers out from
// under the applicant as they pick a month.

const MONTH_OPTIONS = [
  { value: "01", label: "Januar" },
  { value: "02", label: "Februar" },
  { value: "03", label: "März" },
  { value: "04", label: "April" },
  { value: "05", label: "Mai" },
  { value: "06", label: "Juni" },
  { value: "07", label: "Juli" },
  { value: "08", label: "August" },
  { value: "09", label: "September" },
  { value: "10", label: "Oktober" },
  { value: "11", label: "November" },
  { value: "12", label: "Dezember" },
];

const DAY_OPTIONS = Array.from({ length: 31 }, (_, index) => {
  const day = String(index + 1).padStart(2, "0");
  return { value: day, label: day };
});

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

type DateSegments = { day: string; month: string; year: string };

function parseIsoDate(value: string): DateSegments {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    return { day: "", month: "", year: "" };
  }
  const [, year, month, day] = match;
  return { day, month, year };
}

function combineIfComplete(segments: DateSegments): string {
  if (segments.day && segments.month && /^\d{4}$/.test(segments.year)) {
    return `${segments.year}-${segments.month}-${segments.day}`;
  }
  return "";
}

const segmentSelectClassName = clsx(
  "w-full rounded-lg border border-brand-border bg-white px-3 py-2.5 text-brand-charcoal outline-none transition",
  "focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30",
);

type DateOfBirthInputProps = {
  label: string;
  required?: boolean;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
};

// Uncontrolled-internally, controlled-at-the-boundary: the day/month/
// year segments are local state, seeded once from the incoming `value`
// (e.g. an already-saved draft) and never re-derived from it again.
// Only the *combined* ISO string is ever pushed upward via onChange —
// the segments themselves are never reset by a parent re-render, which
// is exactly what must never happen while the applicant is mid-entry.
export function DateOfBirthInput({
  label,
  required,
  value,
  onChange,
  error,
  disabled,
}: DateOfBirthInputProps) {
  const [segments, setSegments] = useState<DateSegments>(() => parseIsoDate(value));
  const fieldsetId = useId();
  const errorId = `${fieldsetId}-error`;
  const dayId = `${fieldsetId}-day`;
  const monthId = `${fieldsetId}-month`;
  const yearId = `${fieldsetId}-year`;

  function updateSegment(partial: Partial<DateSegments>) {
    const next = { ...segments, ...partial };
    setSegments(next);
    onChange(combineIfComplete(next));
  }

  function handleDayChange(event: ChangeEvent<HTMLSelectElement>) {
    updateSegment({ day: event.target.value });
  }

  function handleMonthChange(event: ChangeEvent<HTMLSelectElement>) {
    updateSegment({ month: event.target.value });
  }

  function handleYearChange(event: ChangeEvent<HTMLInputElement>) {
    // Digits only, capped at 4 — never rejects/resets what's already
    // there, just ignores a non-digit keystroke and stops accepting
    // more once 4 digits are typed.
    const digitsOnly = event.target.value.replace(/\D/g, "").slice(0, 4);
    updateSegment({ year: digitsOnly });
  }

  return (
    <fieldset disabled={disabled} className="flex flex-col gap-1.5 border-0 p-0 m-0">
      <legend className="text-sm font-medium text-brand-charcoal">
        {label}
        {required && (
          <span className="text-red-600" aria-hidden="true">
            {" "}
            *
          </span>
        )}
      </legend>
      <div className="grid grid-cols-3 gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={dayId} className="text-xs text-brand-muted">
            Tag
          </label>
          <select
            id={dayId}
            value={segments.day}
            onChange={handleDayChange}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            aria-required={required || undefined}
            className={segmentSelectClassName}
          >
            <option value="" disabled>
              TT
            </option>
            {DAY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={monthId} className="text-xs text-brand-muted">
            Monat
          </label>
          <select
            id={monthId}
            value={segments.month}
            onChange={handleMonthChange}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            aria-required={required || undefined}
            className={segmentSelectClassName}
          >
            <option value="" disabled>
              MM
            </option>
            {MONTH_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={yearId} className="text-xs text-brand-muted">
            Jahr
          </label>
          <input
            id={yearId}
            type="text"
            inputMode="numeric"
            autoComplete="bday-year"
            placeholder="JJJJ"
            value={segments.year}
            onChange={handleYearChange}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            aria-required={required || undefined}
            className={clsx(
              "rounded-lg border border-brand-border px-3 py-2.5 text-brand-charcoal outline-none transition",
              "focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30",
            )}
          />
        </div>
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </fieldset>
  );
}
