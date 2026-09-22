import { describe, expect, test } from "vitest";
import { employeeDocumentsPagedResponseSchema, uploadEmployeeFileResponseSchema } from "@/lib/zvoove/outbound/schemas/employee-document";

describe("employee-document schemas — Ticket T11", () => {
  test("uploadEmployeeFileResponseSchema requires contactId/contactDbId", () => {
    expect(uploadEmployeeFileResponseSchema.safeParse({ contactId: 11, contactDbId: 2 }).success).toBe(true);
    expect(uploadEmployeeFileResponseSchema.safeParse({}).success).toBe(false);
  });

  test("employeeDocumentsPagedResponseSchema parses the real paged GET /v5/employees/{id}/documents shape", () => {
    const result = employeeDocumentsPagedResponseSchema.safeParse({
      metadata: { pageNumber: 1, pageSize: 50, totalPages: 1, totalRecords: 1 },
      data: [{ contactId: 11, contactDbId: 2, fileName: "invoice.pdf" }],
    });
    expect(result.success).toBe(true);
  });

  test("a data entry with null contactId/contactDbId still parses (nullable per the OpenAPI contract)", () => {
    const result = employeeDocumentsPagedResponseSchema.safeParse({ data: [{ contactId: null, contactDbId: null }] });
    expect(result.success).toBe(true);
  });
});
