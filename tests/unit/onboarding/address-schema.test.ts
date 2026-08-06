import { describe, expect, test } from "vitest";
import {
  addressSchema,
  toAddressPayload,
  type AddressFormValues,
} from "@/lib/onboarding/address-schema";

const validPayload = {
  street: "Musterstraße",
  houseNumber: "12a",
  addressAddition: "",
  postalCode: "10115",
  city: "Berlin",
  country: "Deutschland",
  contactPhone: "+49 151 23456789",
};

describe("addressSchema — valid payload", () => {
  test("accepts a full valid payload", () => {
    expect(addressSchema.safeParse(validPayload).success).toBe(true);
  });
});

describe("addressSchema — required fields", () => {
  test.each(["street", "houseNumber", "postalCode", "city", "country", "contactPhone"])(
    "rejects when %s is empty",
    (field) => {
      expect(addressSchema.safeParse({ ...validPayload, [field]: "" }).success).toBe(false);
    },
  );
});

describe("addressSchema — trimming behavior", () => {
  test("trims street", () => {
    const result = addressSchema.safeParse({ ...validPayload, street: "  Musterstraße  " });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.street).toBe("Musterstraße");
  });

  test("trims city", () => {
    const result = addressSchema.safeParse({ ...validPayload, city: "  Berlin  " });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.city).toBe("Berlin");
  });

  test("trims contactPhone", () => {
    const result = addressSchema.safeParse({
      ...validPayload,
      contactPhone: "  +49 151 23456789  ",
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.contactPhone).toBe("+49 151 23456789");
  });

  test("whitespace-only street is rejected (trims to empty, then fails min length)", () => {
    expect(addressSchema.safeParse({ ...validPayload, street: "   " }).success).toBe(false);
  });
});

describe("addressSchema — addressAddition (optional)", () => {
  test("empty is valid", () => {
    expect(addressSchema.safeParse({ ...validPayload, addressAddition: "" }).success).toBe(true);
  });

  test("a supplied value is valid", () => {
    expect(
      addressSchema.safeParse({ ...validPayload, addressAddition: "Hinterhaus, 2. OG" }).success,
    ).toBe(true);
  });
});

describe("addressSchema — country", () => {
  test("rejects an unrecognized country", () => {
    expect(
      addressSchema.safeParse({ ...validPayload, country: "Not A Real Country" }).success,
    ).toBe(false);
  });

  test("accepts any valid COUNTRY_NAMES entry, not only Germany", () => {
    expect(addressSchema.safeParse({ ...validPayload, country: "Kamerun" }).success).toBe(true);
  });
});

describe("addressSchema — contactPhone", () => {
  // Same permissive character class as start-form.ts's phone field — no
  // stricter German-specific format is implemented, so none is tested
  // here.
  test.each(["+49 151 23456789", "0151-23456789", "(030) 123456"])("accepts %s", (phone) => {
    expect(addressSchema.safeParse({ ...validPayload, contactPhone: phone }).success).toBe(true);
  });

  test.each(["call me maybe", "0151/23456789#"])("rejects %s", (phone) => {
    expect(addressSchema.safeParse({ ...validPayload, contactPhone: phone }).success).toBe(false);
  });

  test("rejects input longer than 30 characters", () => {
    const tooLong = "0".repeat(31);
    expect(addressSchema.safeParse({ ...validPayload, contactPhone: tooLong }).success).toBe(
      false,
    );
  });
});

describe("toAddressPayload", () => {
  const values: AddressFormValues = { ...validPayload };

  test("converts empty addressAddition to null", () => {
    expect(toAddressPayload(values).addressAddition).toBeNull();
  });

  test("preserves a supplied addressAddition", () => {
    expect(
      toAddressPayload({ ...values, addressAddition: "Hinterhaus" }).addressAddition,
    ).toBe("Hinterhaus");
  });

  test("passes required fields through unchanged", () => {
    const payload = toAddressPayload(values);
    expect(payload).toMatchObject({
      street: "Musterstraße",
      houseNumber: "12a",
      postalCode: "10115",
      city: "Berlin",
      country: "Deutschland",
      contactPhone: "+49 151 23456789",
    });
  });
});

// Not tested here: applicant-intake phone fallback logic (whether the
// Address step's contactPhone ever falls back to the /start intake
// phone) — that behavior, if any, lives in a service/loader, not in
// this pure schema file, and belongs to Ticket 5.12.3's integration
// coverage.
