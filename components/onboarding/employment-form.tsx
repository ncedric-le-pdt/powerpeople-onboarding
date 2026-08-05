"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  employmentSchema,
  type EmploymentFormValues,
} from "@/lib/onboarding/employment-schema";
import {
  CURRENT_STATUS_OPTIONS,
  HAS_SECONDARY_EMPLOYMENT_OPTIONS,
  SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { saveEmploymentAction } from "@/app/onboarding/[resumeTokenId]/employment/actions";
import { Input } from "@/components/ui/input";
import { Select, type SelectOption } from "@/components/ui/select";
import { Button } from "@/components/ui/button";

type EmploymentFormProps = {
  resumeTokenId: string;
  initialValues: EmploymentFormValues;
};

// Same fallback strategy as PersonalDataForm's Select options (duplicated
// locally rather than imported, since Personal Data's files are out of
// scope for this ticket): a stored value outside the current canonical
// list is never hidden — it's shown as a clearly-labeled fallback option
// so the applicant sees their existing data. Saving without picking a
// supported value is still rejected by employmentSchema.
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

export function EmploymentForm({ resumeTokenId, initialValues }: EmploymentFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);

  const currentStatusOptions = useMemo(
    () =>
      withUnknownValueFallback(
        CURRENT_STATUS_OPTIONS,
        initialValues.currentStatus,
        fallbackSelectOption,
      ),
    [initialValues.currentStatus],
  );
  const hasSecondaryEmploymentOptions = useMemo(
    () =>
      withUnknownValueFallback(
        HAS_SECONDARY_EMPLOYMENT_OPTIONS,
        initialValues.hasSecondaryEmployment,
        fallbackSelectOption,
      ),
    [initialValues.hasSecondaryEmployment],
  );
  const secondaryEmploymentTypeOptions = useMemo(
    () =>
      withUnknownValueFallback(
        SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
        initialValues.secondaryEmploymentType,
        fallbackSelectOption,
      ),
    [initialValues.secondaryEmploymentType],
  );

  const {
    register,
    control,
    handleSubmit,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<EmploymentFormValues>({
    resolver: zodResolver(employmentSchema),
    defaultValues: initialValues,
  });

  const currentStatus = useWatch({ control, name: "currentStatus" });
  const hasSecondaryEmployment = useWatch({ control, name: "hasSecondaryEmployment" });
  const secondaryEmploymentType = useWatch({ control, name: "secondaryEmploymentType" });

  const showOtherCurrentStatus = currentStatus === "other";
  const showApprenticeshipCompanyName = currentStatus === "apprentice";
  const showSecondaryEmploymentType = hasSecondaryEmployment === "yes";
  const showSecondaryEmploymentOther =
    showSecondaryEmploymentType && secondaryEmploymentType === "other";

  // react-hook-form keeps a field's value in form state even after its
  // input unmounts (no shouldUnregister), so switching away from
  // "other" would otherwise silently resubmit a stale explanation.
  // Clearing it here is what makes toEmploymentPayload's "" -> null
  // conversion actually apply once the field is hidden.
  useEffect(() => {
    if (!showOtherCurrentStatus) {
      setValue("otherCurrentStatus", "", { shouldValidate: false });
    }
  }, [showOtherCurrentStatus, setValue]);

  // Same stale-value concern as otherCurrentStatus above, for the
  // apprentice-only company name.
  useEffect(() => {
    if (!showApprenticeshipCompanyName) {
      setValue("apprenticeshipCompanyName", "", { shouldValidate: false });
    }
  }, [showApprenticeshipCompanyName, setValue]);

  // Same stale-value concern, for the secondary-employment type — also
  // covers the case where hasSecondaryEmployment flips from "yes" back
  // to "no" (or is left unanswered again).
  useEffect(() => {
    if (!showSecondaryEmploymentType) {
      setValue("secondaryEmploymentType", "", { shouldValidate: false });
    }
  }, [showSecondaryEmploymentType, setValue]);

  // Same stale-value concern, for the "Sonstiges" free-text
  // explanation — covers both switching the type away from "other" and
  // hiding the whole secondary-employment block.
  useEffect(() => {
    if (!showSecondaryEmploymentOther) {
      setValue("secondaryEmploymentOther", "", { shouldValidate: false });
    }
  }, [showSecondaryEmploymentOther, setValue]);

  const onSubmit = async (data: EmploymentFormValues) => {
    setServerError(null);
    const result = await saveEmploymentAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    router.push(`/onboarding/${resumeTokenId}/bank-tax`);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
        Beschäftigungsangaben
      </h1>

      <Controller
        control={control}
        name="currentStatus"
        render={({ field, fieldState }) => (
          <Select
            label="Aktueller Status"
            placeholder="Bitte wählen"
            required
            options={currentStatusOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showOtherCurrentStatus && (
        <Input
          label="Sonstiger Status"
          required
          error={errors.otherCurrentStatus?.message}
          disabled={isSubmitting}
          {...register("otherCurrentStatus")}
        />
      )}

      {showApprenticeshipCompanyName && (
        <Input
          label="Name des Ausbildungsbetriebs"
          required
          error={errors.apprenticeshipCompanyName?.message}
          disabled={isSubmitting}
          {...register("apprenticeshipCompanyName")}
        />
      )}

      <Input
        label="Frühestmöglicher Eintrittstermin"
        type="date"
        error={errors.desiredStartDate?.message}
        disabled={isSubmitting}
        {...register("desiredStartDate")}
      />

      <Controller
        control={control}
        name="hasSecondaryEmployment"
        render={({ field, fieldState }) => (
          <Select
            label="Sind Sie bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung aus?"
            placeholder="Bitte wählen"
            required
            options={hasSecondaryEmploymentOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showSecondaryEmploymentType && (
        <Controller
          control={control}
          name="secondaryEmploymentType"
          render={({ field, fieldState }) => (
            <Select
              label="Art der bestehenden Beschäftigung"
              placeholder="Bitte wählen"
              required
              options={secondaryEmploymentTypeOptions}
              error={fieldState.error?.message}
              disabled={isSubmitting}
              {...field}
            />
          )}
        />
      )}

      {showSecondaryEmploymentOther && (
        <Input
          label="Sonstige Beschäftigungsart"
          required
          error={errors.secondaryEmploymentOther?.message}
          disabled={isSubmitting}
          {...register("secondaryEmploymentOther")}
        />
      )}

      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}

      <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Link
          href={`/onboarding/${resumeTokenId}/address`}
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
