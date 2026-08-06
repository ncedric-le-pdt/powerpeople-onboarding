import { describe, expect, test } from "vitest";
import { startFormSchema } from "@/lib/validation/start-form";

const validPayload = { email: "applicant@example.com", phone: "+49 151 23456789" };

describe("startFormSchema — email", () => {
  test("required", () => {
    expect(startFormSchema.safeParse({ ...validPayload, email: "" }).success).toBe(false);
  });

  test("accepts a valid email", () => {
    expect(startFormSchema.safeParse(validPayload).success).toBe(true);
  });

  test("rejects a malformed email", () => {
    expect(startFormSchema.safeParse({ ...validPayload, email: "not-an-email" }).success).toBe(
      false,
    );
  });
});

describe("startFormSchema — phone", () => {
  test("required", () => {
    expect(startFormSchema.safeParse({ ...validPayload, phone: "" }).success).toBe(false);
  });

  test.each(["+49 151 23456789", "0151-23456789", "(030) 123456", "0049151234567"])(
    "accepts %s",
    (phone) => {
      expect(startFormSchema.safeParse({ ...validPayload, phone }).success).toBe(true);
    },
  );

  test.each(["call me maybe", "0151/23456789#", "abc123"])("rejects %s", (phone) => {
    expect(startFormSchema.safeParse({ ...validPayload, phone }).success).toBe(false);
  });

  test("has no .trim() transform — whitespace is tolerated as a literal character, not stripped", () => {
    // phoneRegex's character class includes \s, so surrounding spaces
    // pass through unchanged rather than being removed. This documents
    // the schema's actual behavior rather than an assumed trimming step
    // it doesn't implement.
    const result = startFormSchema.safeParse({ ...validPayload, phone: " +49 151 23456789 " });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.phone).toBe(" +49 151 23456789 ");
    }
  });
});

describe("startFormSchema — extra fields", () => {
  test("unrecognized extra keys are silently stripped, not rejected", () => {
    const result = startFormSchema.safeParse({ ...validPayload, unexpectedField: "anything" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("unexpectedField");
    }
  });
});
