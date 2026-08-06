import { describe, expect, test } from "vitest";
import { recoveryFormSchema } from "@/lib/validation/recovery-form";

describe("recoveryFormSchema", () => {
  test("rejects empty email", () => {
    expect(recoveryFormSchema.safeParse({ email: "" }).success).toBe(false);
  });

  test("accepts a valid email", () => {
    expect(recoveryFormSchema.safeParse({ email: "applicant@example.com" }).success).toBe(true);
  });

  test("rejects a malformed email", () => {
    expect(recoveryFormSchema.safeParse({ email: "not-an-email" }).success).toBe(false);
  });

  test("does not trim on its own — the native <input type=email> and the Server Action's own schema handle that", () => {
    // recoveryFormSchema has no .trim(); this documents current
    // behavior rather than inventing a trimming rule this schema
    // doesn't implement (app/start/actions.ts's separate
    // recoveryRequestSchema is what actually trims server-side).
    const result = recoveryFormSchema.safeParse({ email: " applicant@example.com " });
    expect(result.success).toBe(false);
  });

  test("accepts an uppercase email (case normalization happens server-side, not in this schema)", () => {
    expect(recoveryFormSchema.safeParse({ email: "APPLICANT@EXAMPLE.COM" }).success).toBe(true);
  });

  test("schema contains only the email field", () => {
    expect(Object.keys(recoveryFormSchema.shape)).toEqual(["email"]);
  });

  test("performs no applicant-existence validation client-side", () => {
    // Any syntactically valid email passes, known or unknown to the
    // system — existence checking happens only server-side
    // (requestApplicantRecovery), never in this pure client schema.
    expect(recoveryFormSchema.safeParse({ email: "definitely-not-a-real-applicant@example.com" }).success).toBe(
      true,
    );
  });
});
