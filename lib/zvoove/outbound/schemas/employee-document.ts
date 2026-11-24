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
// Loose on purpose: only contactId/contactDbId are modelled, but every OTHER field of a row is kept (passed
// through, never read by name) so that rows sharing a (contactId, contactDbId) pair can be compared in full by
// the list reader: a repeated pair is merged only when all fields except the document-group fields are equal.
// `documentGroupId` / `documentGroupDbId` / `documentGroupName` (nullable) say which group a row lists the file
// under; the live list returns one row per file AND group (observed 2026-11-24: 9 rows, 8 distinct files).
const employeeDocumentEntrySchema = z.looseObject({
  contactId: z.number().int().nullable().optional(),
  contactDbId: z.number().int().nullable().optional(),
});

// PagedMetadata of the paged response. Required: a response without it cannot be proven complete, and the list
// reader (employee-document-list.ts) fails closed on it. PageNumber is ZERO-based (omitted = 0).
const pagedMetadataSchema = z.object({
  pageNumber: z.number().int().min(0),
  pageSize: z.number().int().min(1),
  totalPages: z.number().int().min(0),
  totalRecords: z.number().int().min(0),
});

export const employeeDocumentsPagedResponseSchema = z.object({
  metadata: pagedMetadataSchema,
  // `data` is nullable in the OpenAPI contract (EmployeeDocumentsV5ResponsePagedResponse). A null page is read as an
  // empty page; the reader's count check accepts that only where the metadata promises no record on that page.
  data: z.array(employeeDocumentEntrySchema).nullable(),
});
export type EmployeeDocumentEntry = z.infer<typeof employeeDocumentEntrySchema>;
