"use client";

import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { startFormSchema, type StartFormValues } from "@/lib/validation/start-form";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export function StartForm() {
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<StartFormValues>({
    resolver: zodResolver(startFormSchema),
  });

  const onSubmit = (data: StartFormValues) => {
    console.log(data);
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
