"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  personalDataSchema,
  type PersonalDataFormValues,
} from "@/lib/onboarding/personal-data-schema";
import {
  BRANCH_OPTIONS,
  GENDER_OPTIONS,
  MARITAL_STATUS_OPTIONS,
  SALUTATION_OPTIONS,
  maritalStatusFallbackLabel,
} from "@/lib/onboarding/personal-data-options";
import { buildCountryOptions, buildNationalityOptions } from "@/lib/data/country-utils";
import { savePersonalDataAction } from "@/app/onboarding/[resumeTokenId]/personal-data/actions";
import { Input } from "@/components/ui/input";
import { Select, type SelectOption } from "@/components/ui/select";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { Button } from "@/components/ui/button";
import { DateOfBirthInput } from "@/components/onboarding/date-of-birth-input";

type PersonalDataFormProps = {
  resumeTokenId: string;
  initialValues: PersonalDataFormValues;
};

// If a stored value predates the current option list (or this ticket's
// curated country dataset simply doesn't include it yet), don't just
// drop it silently — show it as a clearly-labeled fallback option so
// the applicant sees their existing data and can choose to update it.
// Saving without changing it will still be rejected by the schema (see
// personal-data-schema.ts) with a message asking them to pick a
// supported value; this only prevents the value from disappearing
// on load.
function withUnknownValueFallback<T extends { value: string; label: string }>(
  options: T[],
  currentValue: string,
  buildFallback: (value: string) => T,
): T[] {
  if (!currentValue || options.some((option) => option.value === currentValue)) {
    return options;
  }
  return [buildFallback(currentValue), ...options];
}

function fallbackSelectOption(value: string): SelectOption {
  return { value, label: `${value} (gespeicherter Wert)` };
}

function fallbackComboboxOption(value: string) {
  return { value, label: `${value} (gespeicherter Wert)`, searchTerms: [value] };
}

export function PersonalDataForm({
  resumeTokenId,
  initialValues,
}: PersonalDataFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);

  const salutationOptions = useMemo(
    () =>
      withUnknownValueFallback(SALUTATION_OPTIONS, initialValues.salutation, fallbackSelectOption),
    [initialValues.salutation],
  );
  const genderOptions = useMemo(
    () => withUnknownValueFallback(GENDER_OPTIONS, initialValues.gender, fallbackSelectOption),
    [initialValues.gender],
  );
  const maritalStatusOptions = useMemo(
    () =>
      withUnknownValueFallback(
        MARITAL_STATUS_OPTIONS,
        initialValues.maritalStatus,
        (value) => ({ value, label: maritalStatusFallbackLabel(value) }),
      ),
    [initialValues.maritalStatus],
  );
  const branchOptions = useMemo(
    () => withUnknownValueFallback(BRANCH_OPTIONS, initialValues.branch, fallbackSelectOption),
    [initialValues.branch],
  );
  const countryOptions = useMemo(
    () =>
      withUnknownValueFallback(
        buildCountryOptions(),
        initialValues.countryOfBirth,
        fallbackComboboxOption,
      ),
    [initialValues.countryOfBirth],
  );
  const nationalityOptions = useMemo(
    () =>
      withUnknownValueFallback(
        buildNationalityOptions(),
        initialValues.nationality,
        fallbackComboboxOption,
      ),
    [initialValues.nationality],
  );

  const {
    register,
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<PersonalDataFormValues>({
    resolver: zodResolver(personalDataSchema),
    defaultValues: initialValues,
  });

  const onSubmit = async (data: PersonalDataFormValues) => {
    setServerError(null);
    const result = await savePersonalDataAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    router.push(`/onboarding/${resumeTokenId}/address`);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
        Persönliche Angaben
      </h1>

      <Controller
        control={control}
        name="salutation"
        render={({ field, fieldState }) => (
          <Select
            label="Anrede"
            required
            placeholder="Bitte wählen"
            options={salutationOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Input
          label="Vorname"
          required
          autoComplete="given-name"
          error={errors.firstName?.message}
          {...register("firstName")}
        />
        <Input
          label="Nachname"
          required
          autoComplete="family-name"
          error={errors.lastName?.message}
          {...register("lastName")}
        />
      </div>

      <Controller
        control={control}
        name="dateOfBirth"
        render={({ field, fieldState }) => (
          <DateOfBirthInput
            label="Geburtsdatum"
            required
            value={field.value}
            onChange={field.onChange}
            error={fieldState.error?.message}
            disabled={isSubmitting}
          />
        )}
      />

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Input
          label="Geburtsort"
          required
          error={errors.placeOfBirth?.message}
          {...register("placeOfBirth")}
        />
        <Controller
          control={control}
          name="countryOfBirth"
          render={({ field, fieldState }) => (
            <SearchableCombobox
              id="countryOfBirth"
              label="Geburtsland"
              required
              value={field.value}
              onChange={field.onChange}
              options={countryOptions}
              placeholder="Bitte wählen"
              searchPlaceholder="Land suchen…"
              emptyMessage="Kein Land gefunden"
              error={fieldState.error?.message}
              disabled={isSubmitting}
            />
          )}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Controller
          control={control}
          name="nationality"
          render={({ field, fieldState }) => (
            <SearchableCombobox
              id="nationality"
              label="Staatsangehörigkeit"
              required
              value={field.value}
              onChange={field.onChange}
              options={nationalityOptions}
              placeholder="Bitte wählen"
              searchPlaceholder="Staatsangehörigkeit suchen…"
              emptyMessage="Keine Staatsangehörigkeit gefunden"
              error={fieldState.error?.message}
              disabled={isSubmitting}
            />
          )}
        />
        <Controller
          control={control}
          name="gender"
          render={({ field, fieldState }) => (
            <Select
              label="Geschlecht"
              required
              placeholder="Bitte wählen"
              options={genderOptions}
              error={fieldState.error?.message}
              disabled={isSubmitting}
              {...field}
            />
          )}
        />
      </div>

      <Controller
        control={control}
        name="maritalStatus"
        render={({ field, fieldState }) => (
          <Select
            label="Familienstand"
            required
            placeholder="Bitte wählen"
            options={maritalStatusOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      <Controller
        control={control}
        name="branch"
        render={({ field, fieldState }) => (
          <Select
            label="Standort"
            required
            placeholder="Bitte wählen"
            options={branchOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}

      <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Link
          href={`/onboarding/${resumeTokenId}`}
          className="text-center text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
        >
          Zurück
        </Link>
        <Button type="submit" disabled={isSubmitting} className="w-full sm:w-auto">
          Speichern und weiter
        </Button>
      </div>
    </form>
  );
}
