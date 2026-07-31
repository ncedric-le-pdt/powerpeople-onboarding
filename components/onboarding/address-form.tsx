"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { addressSchema, type AddressFormValues } from "@/lib/onboarding/address-schema";
import { buildCountryOptions } from "@/lib/data/country-utils";
import { saveAddressAction } from "@/app/onboarding/[resumeTokenId]/address/actions";
import { Input } from "@/components/ui/input";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { Button } from "@/components/ui/button";

type AddressFormProps = {
  resumeTokenId: string;
  email: string | null;
  initialValues: AddressFormValues;
};

// Same fallback strategy as PersonalDataForm's country/nationality
// comboboxes (duplicated locally rather than imported, since Personal
// Data's files are out of scope for this ticket): a stored value
// outside the current curated list is never hidden — it's shown as a
// clearly-labeled fallback option so the applicant sees their existing
// data. Saving without picking a supported value is still rejected by
// addressSchema.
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

function fallbackComboboxOption(value: string) {
  return { value, label: `${value} (gespeicherter Wert)`, searchTerms: [value] };
}

export function AddressForm({ resumeTokenId, email, initialValues }: AddressFormProps) {
  const [serverError, setServerError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const countryOptions = useMemo(
    () =>
      withUnknownValueFallback(
        buildCountryOptions(),
        initialValues.country,
        fallbackComboboxOption,
      ),
    [initialValues.country],
  );

  const {
    register,
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<AddressFormValues>({
    resolver: zodResolver(addressSchema),
    defaultValues: initialValues,
  });

  const onSubmit = async (data: AddressFormValues) => {
    setServerError(null);
    setSaveSuccess(false);
    const result = await saveAddressAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    setSaveSuccess(true);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
        Adresse und Kontakt
      </h1>

      {/* Read-only: never registered with react-hook-form, so it can
          never be part of the submitted values, and there is no editing
          path for it in this form. */}
      <Input
        label="E-Mail-Adresse"
        value={email ?? ""}
        readOnly
        className="cursor-default bg-brand-bg-secondary text-brand-muted"
      />

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Input
          label="Straße"
          required
          autoComplete="address-line1"
          error={errors.street?.message}
          disabled={isSubmitting}
          {...register("street")}
        />
        <Input
          label="Hausnummer"
          required
          error={errors.houseNumber?.message}
          disabled={isSubmitting}
          {...register("houseNumber")}
        />
      </div>

      <Input
        label="Adresszusatz"
        error={errors.addressAddition?.message}
        disabled={isSubmitting}
        {...register("addressAddition")}
      />

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Input
          label="Postleitzahl"
          required
          autoComplete="postal-code"
          error={errors.postalCode?.message}
          disabled={isSubmitting}
          {...register("postalCode")}
        />
        <Input
          label="Stadt"
          required
          autoComplete="address-level2"
          error={errors.city?.message}
          disabled={isSubmitting}
          {...register("city")}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Controller
          control={control}
          name="country"
          render={({ field, fieldState }) => (
            <SearchableCombobox
              id="country"
              label="Land"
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
        <Input
          label="Telefonnummer"
          required
          type="tel"
          autoComplete="tel"
          error={errors.contactPhone?.message}
          disabled={isSubmitting}
          {...register("contactPhone")}
        />
      </div>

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
          href={`/onboarding/${resumeTokenId}/personal-data`}
          className="text-center text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
        >
          Zurück
        </Link>
        <Button type="submit" disabled={isSubmitting} className="w-full sm:w-auto">
          Speichern
        </Button>
      </div>
    </form>
  );
}
