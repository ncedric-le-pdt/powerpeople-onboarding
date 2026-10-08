"use client";

import { useMemo, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { buildCountryOptions } from "@/lib/data/country-utils";
import { STAFF_FORM_FIELDS, type StaffFormField, type StaffFormOption } from "@/lib/staff-edit/form-config";
import type { StaffSection } from "@/lib/staff-edit/field-registry";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";

type StaffSectionFormProps = {
  section: StaffSection;
  title: string;
  initialValues: StaffFormValues;
  isSaving: boolean;
  fieldErrors: Record<string, string>;
  formError: string | null;
  onSubmit: (values: StaffFormValues) => void;
  onCancel: () => void;
  /** Offered after a conflict: reloads the stored values. */
  onReload?: () => void;
};

// A stored value that is no longer offered (a retired option, an unknown
// country) is shown as a clearly labelled fallback instead of being hidden;
// saving it unchanged is tolerated, choosing it newly is not offered.
function withStoredValueFallback(options: readonly StaffFormOption[], current: string): StaffFormOption[] {
  if (current === "" || options.some((option) => option.value === current)) return [...options];
  return [{ value: current, label: `${current} (gespeicherter Wert)` }, ...options];
}

export function StaffSectionForm({
  section,
  title,
  initialValues,
  isSaving,
  fieldErrors,
  formError,
  onSubmit,
  onCancel,
  onReload,
}: StaffSectionFormProps) {
  const [values, setValues] = useState<StaffFormValues>(initialValues);
  const countryOptions = useMemo(() => buildCountryOptions(), []);

  const fields = STAFF_FORM_FIELDS[section];
  const idPrefix = `staff-${section}`;

  function setValue(name: string, value: string) {
    setValues((previous) => ({ ...previous, [name]: value }));
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    onSubmit(values);
  }

  function renderField(field: StaffFormField) {
    const id = `${idPrefix}-${field.name}`;
    const value = values[field.name] ?? "";
    const error = fieldErrors[field.name];

    if (field.type === "select") {
      return (
        <Select
          key={field.name}
          id={id}
          label={field.label}
          required={field.required}
          error={error}
          disabled={isSaving}
          options={withStoredValueFallback(field.options, initialValues[field.name] ?? "")}
          placeholder="Bitte wählen"
          value={value}
          onChange={(event) => setValue(field.name, event.target.value)}
        />
      );
    }

    if (field.type === "country") {
      const base = countryOptions;
      const stored = initialValues[field.name] ?? "";
      const options =
        stored === "" || base.some((option) => option.value === stored)
          ? base
          : [{ value: stored, label: `${stored} (gespeicherter Wert)`, searchTerms: [stored] }, ...base];
      return (
        <SearchableCombobox
          key={field.name}
          id={id}
          label={field.label}
          required={field.required}
          error={error}
          disabled={isSaving}
          options={options}
          value={value}
          onChange={(next) => setValue(field.name, next)}
        />
      );
    }

    return (
      <Input
        key={field.name}
        id={id}
        label={field.label}
        required={field.required}
        error={error}
        disabled={isSaving}
        type={field.type === "tel" ? "tel" : field.type}
        maxLength={field.type === "text" || field.type === "tel" ? field.maxLength : undefined}
        autoComplete={field.type === "text" || field.type === "tel" ? field.autoComplete : undefined}
        min={field.type === "number" ? 1 : undefined}
        value={value}
        onChange={(event) => setValue(field.name, event.target.value)}
      />
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      className="flex flex-col gap-4 rounded-xl border border-brand-pink/40 bg-white p-4 sm:p-5"
      aria-label={`${title} bearbeiten`}
    >
      <h2 className="text-base font-semibold text-brand-charcoal">{title} bearbeiten</h2>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {fields
          .filter((field) => !field.visible || field.visible(values))
          .map((field) => (
            <div key={field.name} className={field.type === "country" ? "sm:col-span-1" : undefined}>
              {renderField(field)}
            </div>
          ))}
      </div>

      {(fieldErrors._form || formError) && (
        <div role="alert" className="flex flex-col gap-2 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
          <p>{formError ?? fieldErrors._form}</p>
          {onReload && (
            <div>
              <Button type="button" variant="secondary" className="px-4 py-2 text-sm" onClick={onReload}>
                Neu laden
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={isSaving}>
          {isSaving ? "Speichern…" : "Speichern"}
        </Button>
        <Button type="button" variant="secondary" onClick={onCancel} disabled={isSaving}>
          Abbrechen
        </Button>
      </div>
    </form>
  );
}
