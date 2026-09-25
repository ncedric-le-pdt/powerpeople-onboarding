import { z } from "zod";

// READ DTO for GET /temp-staffing-de/v1/candidates ("Get all
// candidates") — the only candidate list/search endpoint in the
// documented API (confirmed directly against the OpenAPI spec: no v2–v5
// equivalent exists). Returns a plain array, no pagination metadata —
// safety against an unbounded result comes entirely from how tightly
// the caller scopes OfficeIds/CreatedAfter, never from a page size.
export const zvooveCandidateListItemSchema = z.object({
  candidateId: z.number().int(),
  name: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  officeId: z.number().int().nullable().optional(),
  entryDate: z.string().nullable().optional(),
});

export const zvooveCandidateListResponseSchema = z.array(zvooveCandidateListItemSchema);

export type ZvooveCandidateListItem = z.infer<typeof zvooveCandidateListItemSchema>;
export type ZvooveCandidateListResponse = z.infer<typeof zvooveCandidateListResponseSchema>;
