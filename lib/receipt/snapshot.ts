import { createHash } from "node:crypto";
import { z } from "zod";

// The receipt renderer's only input: the immutable submission snapshot
// (applicant_submissions.snapshot_canonical, schema "submission-snapshot/1" or "/2"), exactly as the
// database builder produced it at submit time. This module parses it strictly enough that a
// malformed or tampered snapshot fails closed instead of producing a misleading receipt, and
// verifies the stored SHA-256 over the canonical text before anything is rendered.

const isoTimestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

const fieldSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  status: z.enum(["answered", "not_answered", "not_applicable", "derived"]),
  value: z.unknown().optional(),
  value_label: z.string().nullable().optional(),
  value_offered: z.boolean().optional(),
  required: z.boolean().optional(),
  empty_label: z.string().optional(),
  sensitivity: z.enum(["financial", "identifier"]).optional(),
  hint: z.string().optional(),
  group: z.string().optional(),
});

const sectionSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  intro: z.string().optional(),
  groups: z.array(z.object({ id: z.string(), heading: z.string(), help: z.string().optional() })),
  fields: z.array(fieldSchema),
});

const documentSchema = z.object({
  document_id: z.string(),
  document_type: z.string(),
  label: z.string(),
  side: z.string().nullable().optional(),
  original_filename: z.string().nullable().optional(),
  mime_type: z.string().nullable().optional(),
  file_size: z.number().nullable().optional(),
  status: z.string(),
  uploaded_at: z.string().nullable().optional(),
});

const declarationSchema = z.object({
  id: z.string(),
  group_heading: z.string().nullable().optional(),
  group_help: z.string().nullable().optional(),
  wording_plain: z.string(),
  presented: z.boolean(),
  status: z.enum(["confirmed", "not_presented"]),
  answer: z.boolean().nullable(),
  confirmed_at: z.string().nullable(),
});

const accessEventSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_recorded") }),
  z.object({
    status: z.literal("recorded"),
    method: z.string(),
    basis: z.string(),
    at: z.string().optional(),
    established_at: z.string().optional(),
    linked_to_submission_by: z.string().optional(),
  }),
]);

export const submissionSnapshotSchema = z.object({
  schema: z.enum(["submission-snapshot/1", "submission-snapshot/2"]),
  form_version: z.string(),
  catalog_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  submitted_at: isoTimestamp,
  applicant_ref: z.string(),
  context: z.object({
    berlin_date: z.string(),
    year: z.number(),
    prior_agency_window_start: z.string(),
  }),
  privacy_notice: z.object({
    version: z.string(),
    catalog_version: z.string().nullable().optional(),
    consistent_with_catalog: z.boolean().nullable().optional(),
    document_path: z.string().nullable().optional(),
    document_sha256: z.string().nullable().optional(),
  }),
  sections: z.array(sectionSchema),
  documents: z.object({
    as_of_submission: z.array(documentSchema),
    outstanding: z.array(z.object({ document_type: z.string(), label: z.string(), is_required: z.boolean() })),
  }),
  declarations: z.array(declarationSchema),
  access: z.object({
    origin: accessEventSchema,
    first_session: accessEventSchema,
    submission_session: accessEventSchema,
    sessions_established: z.number(),
  }),
  identity_assurance: z.object({ level: z.string(), statement: z.string().nullable().optional() }),
  // /1: always { status: "not_collected", reason }. /2 (collection activated): collected | unavailable.
  network: z.object({
    status: z.string(),
    reason: z.string().nullable().optional(),
    client_ip: z.string().nullable().optional(),
    ip_source: z.string().nullable().optional(),
    user_agent: z.string().nullable().optional(),
    user_agent_status: z.string().optional(),
    user_agent_truncated: z.boolean().optional(),
    captured_at: isoTimestamp.optional(),
  }),
  capture: z.object({
    evidence_level: z.enum(["confirmed", "legacy_unconfirmed"]),
    catalog_confirmed_by_caller: z.boolean(),
    fields_total: z.number(),
    fields_applicable: z.number(),
  }),
});

export type SubmissionSnapshot = z.infer<typeof submissionSnapshotSchema>;
export type SnapshotField = z.infer<typeof fieldSchema>;
export type SnapshotAccessEvent = z.infer<typeof accessEventSchema>;

/** The stored evidence row as returned by get_applicant_submission_for_receipt. */
export type StoredSubmissionEvidence = {
  submissionId: string;
  submittedAt: string;
  formVersion: string;
  evidenceLevel: "confirmed" | "legacy_unconfirmed";
  snapshotCanonical: string;
  snapshotSha256: string;
};

export class SnapshotIntegrityError extends Error {
  constructor(readonly code: "snapshot_integrity" | "snapshot_unavailable") {
    super(code);
    this.name = "SnapshotIntegrityError";
  }
}

/**
 * Verifies the stored hash over the canonical text, parses it, and checks that the row metadata
 * agrees with the snapshot's own content. Throws SnapshotIntegrityError (a closed code, never a
 * message containing snapshot content).
 */
export function parseStoredSnapshot(evidence: StoredSubmissionEvidence): SubmissionSnapshot {
  const actual = createHash("sha256").update(evidence.snapshotCanonical, "utf8").digest("hex");
  if (actual !== evidence.snapshotSha256) {
    throw new SnapshotIntegrityError("snapshot_integrity");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(evidence.snapshotCanonical);
  } catch {
    throw new SnapshotIntegrityError("snapshot_integrity");
  }

  const parsed = submissionSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SnapshotIntegrityError("snapshot_integrity");
  }

  const snapshot = parsed.data;
  // The schema version and the network status must agree: /1 never carries network evidence and /2
  // always does. A mismatch is a malformed snapshot, not something to render.
  const collectedSchema = snapshot.schema === "submission-snapshot/2";
  const collectedStatus = snapshot.network.status === "collected" || snapshot.network.status === "unavailable";
  if (collectedSchema !== collectedStatus) {
    throw new SnapshotIntegrityError("snapshot_integrity");
  }
  if (
    snapshot.form_version !== evidence.formVersion ||
    snapshot.capture.evidence_level !== evidence.evidenceLevel
  ) {
    throw new SnapshotIntegrityError("snapshot_integrity");
  }
  return snapshot;
}
