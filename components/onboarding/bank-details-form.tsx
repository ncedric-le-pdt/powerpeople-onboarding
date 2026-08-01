"use client";

import { useState } from "react";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  bankDetailsSchema,
  type BankDetailsFormValues,
} from "@/lib/onboarding/bank-details-schema";
import { saveBankDetailsAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

type BankDetailsFormProps = {
  resumeTokenId: string;
  initialValues: BankDetailsFormValues;
};

export function BankDetailsForm({
  resumeTokenId,
  initialValues,
}: BankDetailsFormProps) {
  const [serverError, setServerError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<BankDetailsFormValues>({
    resolver: zodResolver(bankDetailsSchema),
    defaultValues: initialValues,
  });

  const onSubmit = async (data: BankDetailsFormValues) => {
    setServerError(null);
    setSaveSuccess(false);
    const result = await saveBankDetailsAction(resumeTokenId, data);
    if (!result.success) {
      setServerError(result.error);
      return;
    }
    setSaveSuccess(true);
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

      <Input
        label="Steuer-ID"
        required
        error={errors.taxId?.message}
        disabled={isSubmitting}
        {...register("taxId")}
      />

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
          href={`/onboarding/${resumeTokenId}/employment`}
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
