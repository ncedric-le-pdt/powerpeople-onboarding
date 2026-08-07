"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  officeLoginFormSchema,
  type OfficeLoginFormValues,
} from "@/lib/validation/office-login-form";
import { officeSignInAction } from "@/app/office/login/actions";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export function OfficeLoginForm() {
  const [serverError, setServerError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<OfficeLoginFormValues>({
    resolver: zodResolver(officeLoginFormSchema),
  });

  const onSubmit = async (data: OfficeLoginFormValues) => {
    setServerError(null);
    const result = await officeSignInAction(data);
    if (result?.error) {
      setServerError(result.error);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
      <Input
        label="E-Mail-Adresse"
        type="email"
        autoComplete="username"
        placeholder="name@powerpeople.example"
        error={errors.email?.message}
        {...register("email")}
      />
      <Input
        label="Passwort"
        type="password"
        autoComplete="current-password"
        error={errors.password?.message}
        {...register("password")}
      />
      {serverError && (
        <p role="alert" className="text-sm text-red-600">
          {serverError}
        </p>
      )}
      <Button type="submit" disabled={isSubmitting} className="mt-2 w-full">
        Anmelden
      </Button>
    </form>
  );
}
