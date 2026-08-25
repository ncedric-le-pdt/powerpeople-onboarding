"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { addressSchema, type AddressFormValues } from "@/lib/onboarding/address-schema";
import { buildCountryOptions } from "@/lib/data/country-utils";
import { lookupGermanPostalCodeCities } from "@/lib/data/postal-code-utils";
import { saveAddressAction } from "@/app/onboarding/[resumeTokenId]/address/actions";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { Button } from "@/components/ui/button";

const GERMANY_COUNTRY_NAME = "Deutschland";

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
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);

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
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<AddressFormValues>({
    resolver: zodResolver(addressSchema),
    defaultValues: initialValues,
  });

  const watchedPostalCode = useWatch({ control, name: "postalCode" });
  const watchedCountry = useWatch({ control, name: "country" });
  const watchedCity = useWatch({ control, name: "city" });

  // The German PLZ lookup applies whenever the applicant hasn't
  // explicitly picked a different country yet — not only once they've
  // already selected "Deutschland". "Land" renders below "Postleitzahl"/
  // "Stadt" in this form, so a real applicant filling the page top-to-
  // bottom types their postal code well before reaching the country
  // field; gating on an exact "Deutschland" match meant the lookup could
  // never fire for that (the normal) fill order, since `country` starts
  // as "" (app/onboarding/[resumeTokenId]/address/page.tsx's own
  // `draft?.country ?? ""`). Once the applicant *has* explicitly chosen
  // a non-German country, a coincidentally 5-digit-numeric postal code
  // must not trigger a German-specific lookup — this only suppresses
  // that one explicit-non-Germany case.
  const countryAllowsGermanPostalLookup =
    watchedCountry === GERMANY_COUNTRY_NAME || watchedCountry === "";

  // Multi-locality PLZ candidates awaiting a manual choice (e.g. "01454"
  // resolves to four different towns) — never guessed, per the ticket's
  // own "do not silently choose an incorrect location" requirement.
  // Derived during render (no extra state, no effect-driven setState —
  // react-hooks/set-state-in-effect flags the latter): null whenever
  // there's nothing to disambiguate — country already set to something
  // other than Germany, not a multi-locality PLZ, or the applicant
  // already picked/typed one of the candidates (comparing against the
  // live `city` value is what makes the picker disappear again once
  // resolved, without needing its own dismiss state).
  const plzCityCandidates = useMemo<readonly string[] | null>(() => {
    if (!countryAllowsGermanPostalLookup) {
      return null;
    }
    const cities = lookupGermanPostalCodeCities(watchedPostalCode ?? "");
    if (!cities || cities.length === 1 || cities.includes(watchedCity ?? "")) {
      return null;
    }
    return cities;
  }, [watchedPostalCode, countryAllowsGermanPostalLookup, watchedCity]);

  // Only the actual side effect (writing into react-hook-form's external
  // form state via setValue) belongs in an effect — deriving *whether*
  // to show the picker is handled entirely above, with no component
  // state of its own.
  useEffect(() => {
    if (!countryAllowsGermanPostalLookup) {
      return;
    }
    const cities = lookupGermanPostalCodeCities(watchedPostalCode ?? "");
    if (cities && cities.length === 1) {
      // Fast, clear feedback: a real, unambiguous PLZ fills Ort
      // immediately, no extra click required. A recognized German PLZ
      // is itself strong evidence of the country too — set it alongside
      // Ort whenever the applicant hasn't already chosen one (never
      // overrides an explicit non-empty choice).
      setValue("city", cities[0], { shouldValidate: true, shouldDirty: true });
      if (watchedCountry === "") {
        setValue("country", GERMANY_COUNTRY_NAME, { shouldValidate: true, shouldDirty: true });
      }
    }
  }, [watchedPostalCode, countryAllowsGermanPostalLookup, watchedCountry, setValue]);

  const onSubmit = async (data: AddressFormValues) => {
    setServerError(null);
    const result = await saveAddressAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    router.push(`/onboarding/${resumeTokenId}/employment`);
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

      {plzCityCandidates && (
        <div className="flex flex-col gap-1.5 rounded-lg bg-brand-bg-secondary p-3">
          <p className="text-sm text-brand-charcoal">
            Für diese Postleitzahl gibt es mehrere Orte. Bitte wählen Sie den passenden aus.
          </p>
          <Select
            label="Ort auswählen"
            required
            placeholder="Bitte wählen"
            options={plzCityCandidates.map((cityOption) => ({ value: cityOption, label: cityOption }))}
            value=""
            onChange={(event) => {
              const chosen = event.target.value;
              if (chosen) {
                // Setting city to one of the candidates is what makes
                // plzCityCandidates itself re-derive to null (see
                // above) — the picker disappears as a consequence, not
                // via a separate dismiss call.
                setValue("city", chosen, { shouldValidate: true, shouldDirty: true });
              }
            }}
            disabled={isSubmitting}
          />
        </div>
      )}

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

      <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Link
          href={`/onboarding/${resumeTokenId}/personal-data`}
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
