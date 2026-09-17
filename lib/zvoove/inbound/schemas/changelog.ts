import { z } from "zod";

// READ DTO ONLY, grounded in the OpenAPI spec's
// CandidateChangelogV3ResponsePagedResponse / CandidateChangelogV3Response
// (GET /temp-staffing-de/v3/candidates/changelog). The item schema has no
// per-entry identifier of its own — confirmed during T3's investigation —
// so this module never depends on an "Id" field, and never reads/writes
// the documented `LastId` query parameter. Pagination is driven entirely
// by `metadata.totalPages`/`PageNumber`, and windowing by `From`/`To`.
const zvooveChangelogStatusSchema = z.enum([
  "Updated",
  "Inserted",
  "Deleted",
  "Anonymized",
  "Removed_due_to_legal_reasons",
]);

const zvooveChangelogItemSchema = z.object({
  candidateId: z.number().int(),
  status: zvooveChangelogStatusSchema,
  lastEditDate: z.string().nullable().optional(),
});

const zvoovePagedMetadataSchema = z.object({
  pageNumber: z.number().int(),
  pageSize: z.number().int(),
  totalPages: z.number().int(),
  totalRecords: z.number().int(),
});

export const zvooveCandidateChangelogPageSchema = z.object({
  metadata: zvoovePagedMetadataSchema,
  data: z.array(zvooveChangelogItemSchema).nullable(),
});

export type ZvooveChangelogStatus = z.infer<typeof zvooveChangelogStatusSchema>;
export type ZvooveChangelogItem = z.infer<typeof zvooveChangelogItemSchema>;
export type ZvooveCandidateChangelogPage = z.infer<typeof zvooveCandidateChangelogPageSchema>;
