import { describe, expect, test } from "vitest";
import { officeLoginFormSchema } from "@/lib/validation/office-login-form";

describe("officeLoginFormSchema", () => {
  test("accepts a valid email and non-empty password", () => {
    const result = officeLoginFormSchema.safeParse({
      email: "office@powerpeople.example",
      password: "correct horse battery staple",
    });

    expect(result.success).toBe(true);
  });

  test("rejects an empty email", () => {
    const result = officeLoginFormSchema.safeParse({
      email: "",
      password: "some-password",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        "E-Mail-Adresse ist erforderlich.",
      );
    }
  });

  test("rejects a malformed email", () => {
    const result = officeLoginFormSchema.safeParse({
      email: "not-an-email",
      password: "some-password",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        "Bitte geben Sie eine gültige E-Mail-Adresse ein.",
      );
    }
  });

  test("rejects an empty password", () => {
    const result = officeLoginFormSchema.safeParse({
      email: "office@powerpeople.example",
      password: "",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe("Passwort ist erforderlich.");
    }
  });

  test("does not trim or normalize the password", () => {
    const result = officeLoginFormSchema.safeParse({
      email: "office@powerpeople.example",
      password: "  leading and trailing spaces  ",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.password).toBe("  leading and trailing spaces  ");
    }
  });
});
