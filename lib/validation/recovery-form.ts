import { z } from "zod";

export const recoveryFormSchema = z.object({
  email: z
    .string()
    .min(1, "E-Mail-Adresse ist erforderlich.")
    .email("Bitte geben Sie eine gültige E-Mail-Adresse ein."),
});

export type RecoveryFormValues = z.infer<typeof recoveryFormSchema>;
