import { z } from "zod";

const phoneRegex = /^[0-9+\-()\s]+$/;

export const startFormSchema = z.object({
  email: z
    .string()
    .min(1, "E-Mail-Adresse ist erforderlich.")
    .email("Bitte geben Sie eine gültige E-Mail-Adresse ein."),
  phone: z
    .string()
    .min(1, "Telefonnummer ist erforderlich.")
    .regex(phoneRegex, "Bitte geben Sie eine gültige Telefonnummer ein."),
});

export type StartFormValues = z.infer<typeof startFormSchema>;
