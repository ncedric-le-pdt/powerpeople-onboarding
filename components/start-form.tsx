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
        label="Email"
        type="email"
        autoComplete="email"
        error={errors.email?.message}
        {...register("email")}
      />
      <Input
        label="Phone Number"
        type="tel"
        autoComplete="tel"
        error={errors.phone?.message}
        {...register("phone")}
      />
      <Button type="submit" disabled={isSubmitting} className="mt-2 w-full">
        Continue
      </Button>
    </form>
  );
}
