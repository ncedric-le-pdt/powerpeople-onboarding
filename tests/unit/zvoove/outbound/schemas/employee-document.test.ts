import { describe, expect, test } from "vitest";
import { employeeDocumentsPagedResponseSchema, uploadEmployeeFileResponseSchema } from "@/lib/zvoove/outbound/schemas/employee-document";

describe("employee-document schemas — Ticket T11", () => {
  test("uploadEmployeeFileResponseSchema requires contactId/contactDbId", () => {
    expect(uploadEmployeeFileResponseSchema.safeParse({ contactId: 11, contactDbId: 2 }).success).toBe(true);
    expect(uploadEmployeeFileResponseSchema.safeParse({}).success).toBe(false);
  });

  test("employeeDocumentsPagedResponseSchema parses the real paged GET /v5/employees/{id}/documents shape", () => {
    const result = employeeDocumentsPagedResponseSchema.safeParse({
      metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 1 },
      data: [{ contactId: 11, contactDbId: 2, fileName: "invoice.pdf" }],
    });
    expect(result.success).toBe(true);
  });

  test("a data entry with null contactId/contactDbId still parses (nullable per the OpenAPI contract)", () => {
    const result = employeeDocumentsPagedResponseSchema.safeParse({
      metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 1 },
      data: [{ contactId: null, contactDbId: null }],
    });
    expect(result.success).toBe(true);
  });

  test("data is nullable in the contract: a null page parses (the reader treats it as empty where the metadata allows)", () => {
    expect(employeeDocumentsPagedResponseSchema.safeParse({ metadata: { pageNumber: 0, pageSize: 40, totalPages: 0, totalRecords: 0 }, data: null }).success).toBe(true);
    expect(employeeDocumentsPagedResponseSchema.safeParse({ metadata: { pageNumber: 0, pageSize: 40, totalPages: 0, totalRecords: 0 } }).success).toBe(false);
  });

  test("a response without pagination metadata no longer parses: it cannot be proven complete", () => {
    expect(employeeDocumentsPagedResponseSchema.safeParse({ data: [{ contactId: 1, contactDbId: 2 }] }).success).toBe(false);
    expect(employeeDocumentsPagedResponseSchema.safeParse({ metadata: { pageNumber: 0, pageSize: 40, totalPages: 1 }, data: [] }).success).toBe(false);
    expect(employeeDocumentsPagedResponseSchema.safeParse({ metadata: { pageNumber: -1, pageSize: 40, totalPages: 1, totalRecords: 0 }, data: [] }).success).toBe(false);
  });

  test("a data entry keeps every field it carries, including the document-group fields", () => {
    const result = employeeDocumentsPagedResponseSchema.safeParse({
      metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 1 },
      data: [{ contactId: 11, contactDbId: 2, fileName: "a.pdf", documentGroupId: 5, documentGroupName: "Group", somethingNew: { nested: true } }],
    });
    expect(result.success && result.data.data?.[0]).toMatchObject({ documentGroupId: 5, documentGroupName: "Group", somethingNew: { nested: true } });
  });
});
