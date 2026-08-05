"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  recoveryFormSchema,
  type RecoveryFormValues,
} from "@/lib/validation/recovery-form";
import { requestApplicantRecoveryAction } from "@/app/start/actions";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export function RecoveryForm() {
  const [serverError, setServerError] = useState<string | null>(null);
  // requestApplicantRecoveryAction's NEUTRAL_RECOVERY_MESSAGE is the
  // single server-owned source of truth for this text — stored here
  // rather than duplicated as a second hardcoded client constant, so
  // there is only ever one place that defines the neutral wording.
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<RecoveryFormValues>({
    resolver: zodResolver(recoveryFormSchema),
  });

  const onSubmit = async (data: RecoveryFormValues) => {
    setServerError(null);
    const result = await requestApplicantRecoveryAction(data);

    if (!result.success) {
      setServerError(result.error);
      return;
    }

    setConfirmationMessage(result.message);
  };

  if (confirmationMessage) {
    return (
      <div
        role="status"
        className="rounded-xl border border-brand-border bg-brand-bg-secondary p-4 sm:p-5"
      >
        <p className="text-sm text-brand-charcoal">{confirmationMessage}</p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <Input
        label="E-Mail-Adresse"
        type="email"
        autoComplete="email"
        placeholder="name@beispiel.de"
        error={errors.email?.message}
        {...register("email")}
      />
      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}
      <Button
        type="submit"
        disabled={isSubmitting}
        className="mt-2 w-full sm:w-auto sm:self-center"
      >
        Link anfordern
      </Button>
    </form>
  );
}
