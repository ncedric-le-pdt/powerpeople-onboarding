"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  bankDetailsSchema,
  type BankDetailsFormValues,
} from "@/lib/onboarding/bank-details-schema";
import { saveBankDetailsAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import { BankIdentificationNotice } from "@/components/onboarding/bank-identification-notice";
import { useBankIdentification, type BankLookupSeed } from "@/components/onboarding/use-bank-identification";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { YES_NO_OPTIONS } from "@/lib/onboarding/employment-options";
import { Button } from "@/components/ui/button";

type BankDetailsFormProps = {
  resumeTokenId: string;
  initialValues: BankDetailsFormValues;
  /** BANK-02: the bank of an already saved IBAN, so it shows without a lookup request. */
  initialBankLookup?: BankLookupSeed | null;
};

export function BankDetailsForm({
  resumeTokenId,
  initialValues,
  initialBankLookup = null,
}: BankDetailsFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    control,
    formState: { errors, isSubmitting },
  } = useForm<BankDetailsFormValues>({
    resolver: zodResolver(bankDetailsSchema),
    defaultValues: initialValues,
  });

  // BANK-02: purely informational. The identification shown here is looked up
  // by Bankleitzahl; saving derives it again on the server from the IBAN.
  const ibanValue = useWatch({ control, name: "iban" });
  const bankDisplay = useBankIdentification(resumeTokenId, ibanValue ?? "", initialBankLookup);

  const onSubmit = async (data: BankDetailsFormValues) => {
    setServerError(null);
    const result = await saveBankDetailsAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    router.push(`/onboarding/${resumeTokenId}/additional-info`);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
        Bank- und Steuerangaben
      </h1>

      <Input
        label="Kontoinhaber"
        required
        autoComplete="name"
        error={errors.accountHolder?.message}
        disabled={isSubmitting}
        {...register("accountHolder")}
      />

      <Input
        label="IBAN"
        required
        error={errors.iban?.message}
        disabled={isSubmitting}
        {...register("iban")}
      />

      <BankIdentificationNotice display={bankDisplay} />

      <Input
        label="Steuer-ID"
        error={errors.taxId?.message}
        disabled={isSubmitting}
        {...register("taxId")}
      />

      <Controller
        control={control}
        name="taxIdProvidedToOtherEmployer"
        render={({ field, fieldState }) => (
          <Select
            label="Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben und werden darüber abgerechnet?"
            placeholder="Bitte wählen"
            required
            options={YES_NO_OPTIONS}
            error={fieldState.error?.message}
            disabled={isSubmitting}
            {...field}
          />
        )}
      />

      <Input
        label="Sozialversicherungsnummer"
        hint="Optional. Die 12-stellige Nummer finden Sie z. B. auf Ihrem Sozialversicherungsausweis."
        autoComplete="off"
        error={errors.socialSecurityNumber?.message}
        disabled={isSubmitting}
        {...register("socialSecurityNumber")}
      />

      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}

      <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Link
          href={`/onboarding/${resumeTokenId}/employment`}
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
