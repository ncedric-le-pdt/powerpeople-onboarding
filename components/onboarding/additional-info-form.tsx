"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  createAdditionalInfoSchema,
  type AdditionalInfoFormValues,
} from "@/lib/onboarding/additional-info-schema";
import { INSURANCE_TYPE_OPTIONS, INSURANCE_STATUS_OPTIONS } from "@/lib/onboarding/additional-info-options";
import { saveAdditionalInfoAction } from "@/app/onboarding/[resumeTokenId]/additional-info/actions";
import { Input } from "@/components/ui/input";
import { Select, type SelectOption } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import type { DocumentRequirementRecord } from "@/lib/applicants/document-service";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";

type AdditionalInfoFormProps = {
  resumeTokenId: string;
  initialValues: AdditionalInfoFormValues;
  // Server-derived EU status (Ticket 5.11.6B) — loaded from the
  // database by additional-info/page.tsx, never answered by the
  // applicant. Drives which fields render and which schema variant
  // validates the form; the applicant has no way to override it.
  isEuCitizen: boolean | null;
  // Residence/work permit uploads (UX refinement ticket) — reuse the
  // exact same secure document-upload architecture already established
  // for school/university certificates on the Employment step (Ticket
  // 5.11.4): DocumentUploadRow itself, unmodified, plus the same Server
  // Actions it already calls. Both requirements are only ever non-null
  // for a confirmed non-EU applicant — seed_applicant_document_requirements
  // never seeds either row for an EU applicant.
  residencePermitRequirement: DocumentRequirementRecord | null;
  residencePermitDocuments: ClientDocumentRecord[];
  workPermitRequirement: DocumentRequirementRecord | null;
  workPermitDocuments: ClientDocumentRecord[];
  permitDocumentsLoadFailed: boolean;
  permitDocumentsReadOnly: boolean;
};

// Same fallback strategy as EmploymentForm's Select options (duplicated
// locally rather than imported, since the other forms' files are out of
// scope for this ticket): a stored value outside the current canonical
// list is never hidden — it's shown as a clearly-labeled fallback option
// so the applicant sees their existing data. Saving without picking a
// supported value is still rejected by the schema.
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

export function AdditionalInfoForm({
  resumeTokenId,
  initialValues,
  isEuCitizen,
  residencePermitRequirement,
  residencePermitDocuments,
  workPermitRequirement,
  workPermitDocuments,
  permitDocumentsLoadFailed,
  permitDocumentsReadOnly,
}: AdditionalInfoFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const insuranceTypeOptions = useMemo(
    () =>
      withUnknownValueFallback(
        INSURANCE_TYPE_OPTIONS,
        initialValues.insuranceType,
        fallbackSelectOption,
      ),
    [initialValues.insuranceType],
  );
  const insuranceStatusOptions = useMemo(
    () =>
      withUnknownValueFallback(
        INSURANCE_STATUS_OPTIONS,
        initialValues.insuranceStatus,
        fallbackSelectOption,
      ),
    [initialValues.insuranceStatus],
  );

  // Only ever constructed once isEuCitizen is non-null — see the early
  // return below. useMemo still runs on every render (hooks can't be
  // conditional), but its result is only ever used in the non-null
  // branch.
  const schema = useMemo(
    () => createAdditionalInfoSchema(isEuCitizen ?? false),
    [isEuCitizen],
  );

  const {
    register,
    control,
    handleSubmit,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<AdditionalInfoFormValues>({
    resolver: zodResolver(schema),
    defaultValues: initialValues,
  });

  // react-hook-form keeps a field's value in form state even after its
  // input unmounts (no shouldUnregister) — for an EU applicant the
  // permit date fields never render at all, so this forces them empty
  // up front rather than relying on a mount/unmount transition (there
  // is none: isEuCitizen is fixed for the lifetime of this component
  // instance, set once server-side before the form ever mounts).
  useEffect(() => {
    if (isEuCitizen) {
      setValue("residencePermitValidUntil", "", { shouldValidate: false, shouldDirty: false });
      setValue("workPermitValidUntil", "", { shouldValidate: false, shouldDirty: false });
    }
  }, [isEuCitizen, setValue]);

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

  // Derived EU = null (Ticket 5.11.6B): nationality hasn't been saved
  // yet, or was saved with an unrecognized/legacy value — EU status is
  // not yet determinable. Rather than guess, render only a neutral
  // blocking message and a link back to Personal Data; no insurance or
  // permit fields, no save button — there is nothing that could be
  // saved successfully yet (update_additional_info itself rejects with
  // a generic error until is_eu_citizen is non-null, so a form here
  // would only ever fail).
  if (isEuCitizen === null) {
    return (
      <div className="flex flex-col gap-5">
        <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Weitere Angaben</h1>
        <p className="rounded-lg bg-brand-bg-secondary px-3 py-2 text-sm text-brand-muted">
          Bitte ergänzen Sie zuerst Ihre Staatsangehörigkeit unter „Persönliche Angaben“.
        </p>
        <div>
          <Link
            href={`/onboarding/${resumeTokenId}/personal-data`}
            className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
          >
            Zu den Persönlichen Angaben
          </Link>
        </div>
      </div>
    );
  }

  const showPermitFields = isEuCitizen === false;

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Weitere Angaben</h1>

      <h2 className="text-base font-semibold text-brand-charcoal">Krankenversicherung</h2>

      <Controller
        control={control}
        name="insuranceType"
        render={({ field, fieldState }) => (
          <Select
            label="Versicherungsart"
            placeholder="Bitte wählen"
            required
            options={insuranceTypeOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      <Controller
        control={control}
        name="insuranceStatus"
        render={({ field, fieldState }) => (
          <Select
            label="Versicherungsstatus"
            placeholder="Bitte wählen"
            required
            options={insuranceStatusOptions}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      <Input
        label="Name der Krankenkasse"
        required
        error={errors.providerName?.message}
        disabled={isSubmitting}
        {...register("providerName")}
      />

      {showPermitFields && (
        <>
          <h2 className="text-base font-semibold text-brand-charcoal">
            Aufenthalts- und Arbeitserlaubnis
          </h2>

          <Input
            label="Aufenthaltstitel gültig bis"
            type="date"
            error={errors.residencePermitValidUntil?.message}
            disabled={isSubmitting}
            {...register("residencePermitValidUntil")}
          />
          {permitDocumentsLoadFailed ? (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Der Upload ist aktuell nicht verfügbar. Bitte versuchen Sie es später erneut.
            </p>
          ) : (
            residencePermitRequirement && (
              <DocumentUploadRow
                resumeTokenId={resumeTokenId}
                requirement={residencePermitRequirement}
                activeDocuments={residencePermitDocuments}
                onDocumentsChanged={() => router.refresh()}
                readOnly={permitDocumentsReadOnly}
              />
            )
          )}

          <Input
            label="Arbeitserlaubnis gültig bis"
            type="date"
            error={errors.workPermitValidUntil?.message}
            disabled={isSubmitting}
            {...register("workPermitValidUntil")}
          />
          {permitDocumentsLoadFailed ? (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Der Upload ist aktuell nicht verfügbar. Bitte versuchen Sie es später erneut.
            </p>
          ) : (
            workPermitRequirement && (
              <DocumentUploadRow
                resumeTokenId={resumeTokenId}
                requirement={workPermitRequirement}
                activeDocuments={workPermitDocuments}
                onDocumentsChanged={() => router.refresh()}
                readOnly={permitDocumentsReadOnly}
              />
            )
          )}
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
