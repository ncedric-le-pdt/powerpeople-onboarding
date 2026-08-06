import { describe, expect, test } from "vitest";
import {
  bankDetailsSchema,
  toBankDetailsPayload,
  type BankDetailsFormValues,
} from "@/lib/onboarding/bank-details-schema";

const VALID_IBAN = "DE89370400440532013000";
const VALID_TAX_ID = "86095742719";

const basePayload = {
  accountHolder: "Max Mustermann",
  iban: VALID_IBAN,
  taxId: "",
};

describe("bankDetailsSchema — accountHolder", () => {
  test("rejects empty", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, accountHolder: "" }).success).toBe(
      false,
    );
  });

  test("trims surrounding whitespace", () => {
    const result = bankDetailsSchema.safeParse({ ...basePayload, accountHolder: "  Max Mustermann  " });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.accountHolder).toBe("Max Mustermann");
    }
  });
});

describe("bankDetailsSchema — iban", () => {
  test("accepts a valid German IBAN", () => {
    expect(bankDetailsSchema.safeParse(basePayload).success).toBe(true);
  });

  test("accepts a valid non-German IBAN", () => {
    expect(
      bankDetailsSchema.safeParse({ ...basePayload, iban: "GB29NWBK60161331926819" }).success,
    ).toBe(true);
  });

  test("normalizes spaces and lowercase on the way in", () => {
    const result = bankDetailsSchema.safeParse({
      ...basePayload,
      iban: "de89 3704 0044 0532 0130 00",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.iban).toBe(VALID_IBAN);
    }
  });

  test("rejects malformed input", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, iban: "not-an-iban" }).success).toBe(
      false,
    );
  });

  test("rejects checksum-invalid IBAN", () => {
    expect(
      bankDetailsSchema.safeParse({ ...basePayload, iban: "DE89370400440532013001" }).success,
    ).toBe(false);
  });

  test("rejects empty", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, iban: "" }).success).toBe(false);
  });

  test("rejects whitespace-only", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, iban: "   " }).success).toBe(false);
  });
});

describe("bankDetailsSchema — taxId", () => {
  test("accepts empty (optional)", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, taxId: "" }).success).toBe(true);
  });

  test("accepts whitespace-only and normalizes to empty", () => {
    const result = bankDetailsSchema.safeParse({ ...basePayload, taxId: "   " });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.taxId).toBe("");
    }
  });

  test("accepts a valid Steuer-ID", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, taxId: VALID_TAX_ID }).success).toBe(
      true,
    );
  });

  test("rejects malformed input", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, taxId: "123" }).success).toBe(false);
  });

  test("rejects checksum-invalid Steuer-ID", () => {
    expect(bankDetailsSchema.safeParse({ ...basePayload, taxId: "86095742718" }).success).toBe(
      false,
    );
  });
});

describe("toBankDetailsPayload", () => {
  const values: BankDetailsFormValues = {
    accountHolder: "Max Mustermann",
    iban: VALID_IBAN,
    taxId: "",
  };

  test("converts empty taxId to null", () => {
    expect(toBankDetailsPayload(values).taxId).toBeNull();
  });

  test("preserves a supplied taxId", () => {
    expect(toBankDetailsPayload({ ...values, taxId: VALID_TAX_ID }).taxId).toBe(VALID_TAX_ID);
  });

  test("passes accountHolder and iban through unchanged", () => {
    const payload = toBankDetailsPayload(values);
    expect(payload.accountHolder).toBe("Max Mustermann");
    expect(payload.iban).toBe(VALID_IBAN);
  });
});
