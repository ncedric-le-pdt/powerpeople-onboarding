import { describe, expect, test } from "vitest";
import { zvooveEmployeeSchema } from "@/lib/zvoove/schemas/employee";

const MINIMAL_EMPLOYEE_RESPONSE = {
  id: 100006887,
  officeId: 100,
  firstName: "Cedric",
  lastName: "Testperson",
  email: "cedric@example.invalid",
};

describe("zvooveEmployeeSchema", () => {
  test("accepts a valid minimal employee response", () => {
    const result = zvooveEmployeeSchema.safeParse(MINIMAL_EMPLOYEE_RESPONSE);
    expect(result.success).toBe(true);
  });

  test("extracts exactly the declared fields", () => {
    const result = zvooveEmployeeSchema.parse(MINIMAL_EMPLOYEE_RESPONSE);
    expect(Object.keys(result).sort()).toEqual(["email", "firstName", "id", "lastName", "officeId"]);
  });

  test.each(["id", "officeId", "firstName", "lastName"] as const)(
    "rejects a response missing the required field %s",
    (field) => {
      const broken = { ...MINIMAL_EMPLOYEE_RESPONSE };
      delete (broken as Record<string, unknown>)[field];
      expect(zvooveEmployeeSchema.safeParse(broken).success).toBe(false);
    },
  );

  test("firstName/lastName may be present-but-null (required key, nullable value) — unlike the candidate schema", () => {
    const result = zvooveEmployeeSchema.safeParse({ ...MINIMAL_EMPLOYEE_RESPONSE, firstName: null, lastName: null });
    expect(result.success).toBe(true);
  });

  test("rejects a malformed (string) id", () => {
    expect(zvooveEmployeeSchema.safeParse({ ...MINIMAL_EMPLOYEE_RESPONSE, id: "100006887" }).success).toBe(false);
  });

  test("rejects a malformed (string) officeId", () => {
    expect(zvooveEmployeeSchema.safeParse({ ...MINIMAL_EMPLOYEE_RESPONSE, officeId: "100" }).success).toBe(false);
  });

  test("accepts email absent — it is not a required key", () => {
    const withoutEmail: Record<string, unknown> = { ...MINIMAL_EMPLOYEE_RESPONSE };
    delete withoutEmail.email;
    expect(zvooveEmployeeSchema.safeParse(withoutEmail).success).toBe(true);
  });
});
