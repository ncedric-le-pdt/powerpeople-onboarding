import { z } from "zod";

// Ticket T11 — response schemas for the candidate Kontakt endpoints,
// scoped to exactly the fields this ticket's adapter reads. Every field
// consumed is validated; fields this ticket never reads (subject,
// description, reminderOperators, etc.) are intentionally omitted rather
// than modeled, matching this project's "only model what's used" schema
// discipline elsewhere in lib/zvoove/outbound/schemas/.

// GET /temp-staffing-de/v1/candidates/{candidateId}/contacts — used only
// for Kontakt-creation reconciliation (id + contactTypeId), never for
// file-level reconciliation (see candidateContactFileV2Schema below,
// which is the endpoint whose file identifiers actually match the
// upload response and the shared content-read endpoint).
export const candidateContactSchema = z.object({
  id: z.number().int(),
  contactTypeId: z.string().nullable().optional(),
  // "Thema". Read only to tell PowerPeople's own PE Kontakt (subject "PE") from a manually created
  // PE Kontakt of the tenant, whose subject is free descriptive text. Never logged.
  subject: z.string().nullable().optional(),
});
export type ZvooveCandidateContact = z.infer<typeof candidateContactSchema>;

export const candidateContactListSchema = z.array(candidateContactSchema);

// POST /temp-staffing-de/v2/candidates/{candidateId}/contacts response —
// Ticket T11.1: the v2 single-contact endpoint returns a bare created
// Kontakt id (int), not an array — a genuine contract difference from
// the deprecated v1 batch endpoint this replaced (POST
// /v1/candidates/{id}/contacts, which returned an array of ids for its
// array-of-requests body).
export const candidateContactCreateResponseSchema = z.number().int();

// GET /temp-staffing-de/v2/candidates/{candidateId}/contacts/files —
// CandidateContactFileV2Response. contactId + contactDbId together are
// exactly the identifier pair the content-read endpoint
// (GET /v1/documents/{contactId}/{contactDbId}/content) and the upload
// response (UploadCandidateContactFileResponse) both use — this is the
// endpoint T11's before/after diff reconciles against.
export const candidateContactFileV2Schema = z.object({
  contactId: z.number().int(),
  contactDbId: z.number().int(),
});
export type ZvooveCandidateContactFile = z.infer<typeof candidateContactFileV2Schema>;

export const candidateContactFileListSchema = z.array(candidateContactFileV2Schema);

// POST /temp-staffing-de/v2/candidates/{candidateId}/contacts/files
// response — UploadCandidateContactFileResponse.
export const uploadCandidateContactFileResponseSchema = z.object({
  contactId: z.number().int(),
  contactDbId: z.number().int(),
});
export type UploadCandidateContactFileResponse = z.infer<typeof uploadCandidateContactFileResponseSchema>;
