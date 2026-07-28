"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { startFormSchema, type StartFormValues } from "@/lib/validation/start-form";
import { startOnboardingAction } from "@/app/start/actions";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export function StartForm() {
  const [serverError, setServerError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<StartFormValues>({
    resolver: zodResolver(startFormSchema),
  });

  const onSubmit = async (data: StartFormValues) => {
    setServerError(null);
    const result = await startOnboardingAction(data);
    if (result?.error) {
      setServerError(result.error);
    }
  };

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
      <Input
        label="Telefonnummer"
        type="tel"
        autoComplete="tel"
        placeholder="+49 123 456789"
        error={errors.phone?.message}
        {...register("phone")}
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
        Weiter
      </Button>
    </form>
  );
}
