import { z } from "zod";

// Ticket T11 — response schemas for the employee direct-file-upload
// endpoints, scoped to exactly the fields this ticket's adapter reads
// (same "only model what's used" discipline as candidate-contact.ts).

// POST /temp-staffing-de/v1/employees/{id}/files response —
// UploadEmployeeFileResponse. Same contactId/contactDbId identifier pair
// as the candidate side — both are usable with the shared content-read
// endpoint (GET /v1/documents/{contactId}/{contactDbId}/content), per the
// OpenAPI contract (that endpoint takes only contactId/contactDbId, with
// no candidate/employee-scoping parameter of its own).
export const uploadEmployeeFileResponseSchema = z.object({
  contactId: z.number().int(),
  contactDbId: z.number().int(),
});
export type UploadEmployeeFileResponse = z.infer<typeof uploadEmployeeFileResponseSchema>;

// GET /temp-staffing-de/v5/employees/{id}/documents (paged) — this
// ticket's before/after diff source for employee upload reconciliation.
// Only the identifier pair is modeled; every other field on
// EmployeeDocumentsV5Response (fileName, billing period, document group,
// etc.) is irrelevant to reconciliation and intentionally not read.
const employeeDocumentEntrySchema = z.object({
  contactId: z.number().int().nullable().optional(),
  contactDbId: z.number().int().nullable().optional(),
});

export const employeeDocumentsPagedResponseSchema = z.object({
  data: z.array(employeeDocumentEntrySchema),
});
export type EmployeeDocumentEntry = z.infer<typeof employeeDocumentEntrySchema>;
