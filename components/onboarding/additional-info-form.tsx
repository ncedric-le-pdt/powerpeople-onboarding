"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  additionalInfoSchema,
  type AdditionalInfoFormValues,
} from "@/lib/onboarding/additional-info-schema";
import {
  HEALTH_INSURANCE_TYPE_OPTIONS,
  YES_NO_OPTIONS,
} from "@/lib/onboarding/additional-info-options";
import { saveAdditionalInfoAction } from "@/app/onboarding/[resumeTokenId]/additional-info/actions";
import { Input } from "@/components/ui/input";
import { Select, type SelectOption } from "@/components/ui/select";
import { Button } from "@/components/ui/button";

type AdditionalInfoFormProps = {
  resumeTokenId: string;
  initialValues: AdditionalInfoFormValues;
};

// Same fallback strategy as EmploymentForm's Select options (duplicated
// locally rather than imported, since the other forms' files are out of
// scope for this ticket): a stored value outside the current canonical
// list is never hidden — it's shown as a clearly-labeled fallback option
// so the applicant sees their existing data. Saving without picking a
// supported value is still rejected by additionalInfoSchema.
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

export function AdditionalInfoForm({ resumeTokenId, initialValues }: AdditionalInfoFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const healthInsuranceTypeOptions = useMemo(
    () =>
      withUnknownValueFallback(
        HEALTH_INSURANCE_TYPE_OPTIONS,
        initialValues.healthInsuranceType,
        fallbackSelectOption,
      ),
    [initialValues.healthInsuranceType],
  );
  const isEuCitizenOptions = useMemo(
    () =>
      withUnknownValueFallback(YES_NO_OPTIONS, initialValues.isEuCitizen, fallbackSelectOption),
    [initialValues.isEuCitizen],
  );
  const hasResidencePermitOptions = useMemo(
    () =>
      withUnknownValueFallback(
        YES_NO_OPTIONS,
        initialValues.hasResidencePermit,
        fallbackSelectOption,
      ),
    [initialValues.hasResidencePermit],
  );
  const hasWorkPermitOptions = useMemo(
    () =>
      withUnknownValueFallback(YES_NO_OPTIONS, initialValues.hasWorkPermit, fallbackSelectOption),
    [initialValues.hasWorkPermit],
  );

  const {
    register,
    control,
    handleSubmit,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<AdditionalInfoFormValues>({
    resolver: zodResolver(additionalInfoSchema),
    defaultValues: initialValues,
  });

  const isEuCitizen = useWatch({ control, name: "isEuCitizen" });
  const showPermitFields = isEuCitizen === "no";

  // react-hook-form keeps a field's value in form state even after its
  // input unmounts (no shouldUnregister), so switching back to "yes"
  // (or leaving it unanswered) would otherwise silently resubmit stale
  // permit answers. Clearing them here is what makes
  // toAdditionalInfoPayload's forced-null EU-citizen behavior line up
  // with what the hidden fields actually contain — same philosophy as
  // employment-form.tsx's otherCurrentStatus clearing.
  useEffect(() => {
    if (!showPermitFields) {
      setValue("hasResidencePermit", "", { shouldValidate: false, shouldDirty: true });
      setValue("hasWorkPermit", "", { shouldValidate: false, shouldDirty: true });
      setValue("permitValidUntil", "", { shouldValidate: false, shouldDirty: true });
    }
  }, [showPermitFields, setValue]);

  const onSubmit = async (data: AdditionalInfoFormValues) => {
    setServerError(null);
    setSaveSuccess(false);
    const result = await saveAdditionalInfoAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    setSaveSuccess(true);
    router.push(`/onboarding/${resumeTokenId}/documents`);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Weitere Angaben</h1>

      <h2 className="text-base font-semibold text-brand-charcoal">Krankenversicherung</h2>

      <Controller
        control={control}
        name="healthInsuranceType"
        render={({ field, fieldState }) => (
          <Select
            label="Art der Krankenversicherung"
            placeholder="Bitte wählen"
            required
            options={healthInsuranceTypeOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      <Input
        label="Krankenkasse / Versicherer"
        required
        error={errors.healthInsuranceProviderName?.message}
        disabled={isSubmitting}
        {...register("healthInsuranceProviderName")}
      />

      <h2 className="text-base font-semibold text-brand-charcoal">Notfallkontakt</h2>

      <Input
        label="Vorname der Notfallkontaktperson"
        required
        error={errors.emergencyFirstName?.message}
        disabled={isSubmitting}
        {...register("emergencyFirstName")}
      />

      <Input
        label="Nachname der Notfallkontaktperson"
        required
        error={errors.emergencyLastName?.message}
        disabled={isSubmitting}
        {...register("emergencyLastName")}
      />

      <Input
        label="Beziehung zur Notfallkontaktperson"
        required
        error={errors.emergencyRelationship?.message}
        disabled={isSubmitting}
        {...register("emergencyRelationship")}
      />

      <Input
        label="Telefonnummer der Notfallkontaktperson"
        type="tel"
        required
        error={errors.emergencyPhone?.message}
        disabled={isSubmitting}
        {...register("emergencyPhone")}
      />

      <h2 className="text-base font-semibold text-brand-charcoal">
        Aufenthalts- und Arbeitserlaubnis
      </h2>

      <Controller
        control={control}
        name="isEuCitizen"
        render={({ field, fieldState }) => (
          <Select
            label="Sind Sie EU-Bürger/in?"
            placeholder="Bitte wählen"
            required
            options={isEuCitizenOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      {showPermitFields && (
        <>
          <Controller
            control={control}
            name="hasResidencePermit"
            render={({ field, fieldState }) => (
              <Select
                label="Besitzen Sie einen gültigen Aufenthaltstitel?"
                placeholder="Bitte wählen"
                required
                options={hasResidencePermitOptions}
                error={fieldState.error?.message}
                disabled={isSubmitting}
                {...field}
              />
            )}
          />

          <Controller
            control={control}
            name="hasWorkPermit"
            render={({ field, fieldState }) => (
              <Select
                label="Besitzen Sie eine gültige Arbeitserlaubnis?"
                placeholder="Bitte wählen"
                required
                options={hasWorkPermitOptions}
                error={fieldState.error?.message}
                disabled={isSubmitting}
                {...field}
              />
            )}
          />

          <Input
            label="Gültig bis"
            type="date"
            error={errors.permitValidUntil?.message}
            disabled={isSubmitting}
            {...register("permitValidUntil")}
          />
        </>
      )}

      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}
      {saveSuccess && (
        <p role="status" className="text-sm text-green-700">
          Ihre Angaben wurden gespeichert.
        </p>
      )}

      <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Link
          href={`/onboarding/${resumeTokenId}/bank-tax`}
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
