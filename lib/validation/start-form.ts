import { z } from "zod";

const phoneRegex = /^[0-9+\-()\s]+$/;

export const startFormSchema = z.object({
  email: z
    .string()
    .min(1, "Email is required")
    .email("Enter a valid email address"),
  phone: z
    .string()
    .min(1, "Phone number is required")
    .regex(phoneRegex, "Enter a valid phone number"),
});

export type StartFormValues = z.infer<typeof startFormSchema>;
